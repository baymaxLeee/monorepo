import asyncio
import logging
from contextlib import suppress
from typing import Literal

from config import get_settings
from infrastructure.persistence.claim_intents import claim_pending, settle_delivery
from infrastructure.persistence.models.asset_claim_intent import AssetClaimIntentRow
from infrastructure.storage_client import get_storage_client

logger = logging.getLogger("knowledge.asset")


async def dispatch_pending_asset_claims(*, limit: int = 100) -> int:
    rows = await claim_pending(limit)
    client = get_storage_client()

    async def deliver(row: AssetClaimIntentRow) -> tuple[AssetClaimIntentRow, Literal["ok", "error"], str | None]:
        try:
            await client.deliver_claim(row)
            return row, "ok", None
        except Exception as exc:
            logger.warning("asset claim delivery failed for %s:%s", row.owner_type, row.owner_id, exc_info=True)
            return row, "error", str(exc)[:500]

    results = await asyncio.gather(*(deliver(row) for row in rows))
    await settle_delivery(results)
    return sum(status == "ok" for _, status, _ in results)


async def run_asset_claim_relay(stop: asyncio.Event) -> None:
    interval = max(get_settings().storage_claim_dispatch_interval_seconds, 1.0)
    while not stop.is_set():
        try:
            await dispatch_pending_asset_claims()
        except Exception:
            logger.exception("asset claim relay failed; retrying")
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=interval)
