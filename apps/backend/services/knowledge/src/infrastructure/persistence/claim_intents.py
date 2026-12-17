from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import case, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from infrastructure.persistence.database import get_session_factory, write_tx
from infrastructure.persistence.models.asset_claim_intent import AssetClaimIntentRow


async def ensure_content_claim_active(
    session: AsyncSession,
    *,
    tenant_id: str,
    workspace_id: str,
    owner_type: str,
    owner_id: str,
    asset_id: str,
    revision_id: str,
) -> None:
    now = datetime.now(UTC)
    resource_changed = or_(
        AssetClaimIntentRow.asset_id.is_distinct_from(asset_id),
        AssetClaimIntentRow.revision_id.is_distinct_from(revision_id),
        AssetClaimIntentRow.kind.is_distinct_from("strong"),
    )
    reactivating = AssetClaimIntentRow.desired_state == "released"
    await session.execute(
        insert(AssetClaimIntentRow)
        .values(
            owner_type=owner_type,
            owner_id=owner_id,
            slot="source",
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            asset_id=asset_id,
            revision_id=revision_id,
            kind="strong",
            generation=1,
            desired_state="active",
            next_attempt_at=now,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=[
                AssetClaimIntentRow.tenant_id,
                AssetClaimIntentRow.workspace_id,
                AssetClaimIntentRow.owner_type,
                AssetClaimIntentRow.owner_id,
                AssetClaimIntentRow.slot,
            ],
            set_={
                "tenant_id": tenant_id,
                "workspace_id": workspace_id,
                "asset_id": asset_id,
                "revision_id": revision_id,
                "kind": "strong",
                "generation": case(
                    (or_(resource_changed, reactivating), AssetClaimIntentRow.generation + 1),
                    else_=AssetClaimIntentRow.generation,
                ),
                "desired_state": "active",
                "delivered_at": None,
                "attempt_count": 0,
                "next_attempt_at": now,
                "lease_until": None,
                "state_version": AssetClaimIntentRow.state_version + 1,
                "last_error": None,
                "updated_at": now,
            },
            where=or_(resource_changed, AssetClaimIntentRow.desired_state != "active"),
        )
    )


async def mark_asset_claims_released(
    session: AsyncSession,
    *,
    tenant_id: str,
    workspace_id: str,
    owner_type: str,
    owner_ids: list[str],
    slot: str = "source",
) -> int:
    if not owner_ids:
        return 0
    now = datetime.now(UTC)
    result = await session.execute(
        update(AssetClaimIntentRow)
        .where(
            AssetClaimIntentRow.tenant_id == tenant_id,
            AssetClaimIntentRow.workspace_id == workspace_id,
            AssetClaimIntentRow.owner_type == owner_type,
            AssetClaimIntentRow.owner_id.in_(owner_ids),
            AssetClaimIntentRow.slot == slot,
            AssetClaimIntentRow.desired_state != "released",
        )
        .values(
            desired_state="released",
            delivered_at=None,
            next_attempt_at=now,
            lease_until=None,
            state_version=AssetClaimIntentRow.state_version + 1,
            attempt_count=0,
            last_error=None,
            updated_at=now,
        )
        .returning(AssetClaimIntentRow.owner_id)
    )
    return len(result.scalars().all())


async def ensure_document_claim_active(
    session: AsyncSession, *, tenant_id: str, workspace_id: str, document_id: str, asset_id: str, revision_id: str
) -> None:
    await ensure_content_claim_active(
        session,
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        owner_type="document",
        owner_id=document_id,
        asset_id=asset_id,
        revision_id=revision_id,
    )


async def claim_pending(limit: int) -> list[AssetClaimIntentRow]:
    now = datetime.now(UTC)
    lease_until = now + timedelta(seconds=30)
    factory = get_session_factory()
    async with factory() as session, write_tx(session):
        rows = list(
            (
                await session.scalars(
                    select(AssetClaimIntentRow)
                    .where(
                        AssetClaimIntentRow.delivered_at.is_(None),
                        AssetClaimIntentRow.next_attempt_at <= now,
                        (AssetClaimIntentRow.lease_until.is_(None)) | (AssetClaimIntentRow.lease_until <= now),
                    )
                    .order_by(
                        AssetClaimIntentRow.next_attempt_at,
                        AssetClaimIntentRow.updated_at,
                        AssetClaimIntentRow.tenant_id,
                        AssetClaimIntentRow.workspace_id,
                        AssetClaimIntentRow.owner_id,
                    )
                    .with_for_update(skip_locked=True)
                    .limit(limit)
                )
            ).all()
        )
        for row in rows:
            row.lease_until = lease_until
            row.state_version += 1
        await session.flush()
    return rows


async def settle_delivery(results: Sequence[tuple[AssetClaimIntentRow, str, str | None]]) -> None:
    factory = get_session_factory()
    if results:
        async with factory() as session, write_tx(session):
            committed_at = datetime.now(UTC)
            for row, status, error in results:
                identity = (
                    AssetClaimIntentRow.tenant_id == row.tenant_id,
                    AssetClaimIntentRow.workspace_id == row.workspace_id,
                    AssetClaimIntentRow.owner_type == row.owner_type,
                    AssetClaimIntentRow.owner_id == row.owner_id,
                    AssetClaimIntentRow.slot == row.slot,
                    AssetClaimIntentRow.generation == row.generation,
                    AssetClaimIntentRow.desired_state == row.desired_state,
                    AssetClaimIntentRow.state_version == row.state_version,
                    AssetClaimIntentRow.lease_until > committed_at,
                )
                values = (
                    {
                        "delivered_at": committed_at,
                        "lease_until": None,
                        "state_version": row.state_version + 1,
                        "last_error": None,
                        "updated_at": committed_at,
                    }
                    if status == "ok"
                    else {
                        "attempt_count": AssetClaimIntentRow.attempt_count + 1,
                        "next_attempt_at": committed_at
                        + timedelta(seconds=min(300, 2 ** min(row.attempt_count + 1, 8))),
                        "lease_until": None,
                        "state_version": row.state_version + 1,
                        "last_error": error,
                        "updated_at": committed_at,
                    }
                )
                await session.execute(update(AssetClaimIntentRow).where(*identity).values(**values))
