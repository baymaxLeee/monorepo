"""Document domain helpers."""

from infrastructure.persistence.models.document import DocumentRow

from application.contracts.document import Document


def document_to_schema(row: DocumentRow, *, include_content: bool = False) -> Document:
    return Document(
        id=row.id,
        user_id=row.user_id,
        workspace_id=row.workspace_id,
        tenant_id=row.tenant_id,
        conversation_id=row.conversation_id,
        kind=row.kind,  # type: ignore[arg-type]
        title=row.title,
        filename=row.filename,
        mime_type=row.mime_type,
        editable_source=row.editable_source,
        content_md=row.content_md if include_content else "",
        source_size=row.source_size,
        source_mime_type=row.source_mime_type,
        asset_id=row.asset_id,
        source_revision_id=row.source_revision_id,
        source_sha256=row.source_sha256,
        source_filename=row.source_filename,
        ingest_status=row.ingest_status,  # type: ignore[arg-type]
        ingest_progress=row.ingest_progress,
        ingest_error=row.ingest_error,
        index_status=row.index_status,  # type: ignore[arg-type]
        index_error=row.index_error,
        created_at=row.created_at.isoformat(),
        updated_at=row.updated_at.isoformat(),
    )


def needs_processing(row: DocumentRow) -> bool:
    return row.kind == "source" and (
        row.ingest_status in {"received", "converting", "failed"}
        or (row.ingest_status == "ready" and row.index_status in {"pending", "indexing", "failed"})
    )
