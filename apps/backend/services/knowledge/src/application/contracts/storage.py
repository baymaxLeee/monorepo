from datetime import datetime
from typing import Literal

from pydantic import BaseModel


class StorageRevision(BaseModel):
    asset_id: str
    revision_id: str
    filename: str
    media_type: str
    size_bytes: int
    sha256: str


class StorageDelivery(BaseModel):
    asset_id: str
    revision_id: str
    url: str
    expires_at: datetime
    filename: str
    media_type: str
    size_bytes: int


class StorageUploadSession(BaseModel):
    upload_session_id: str
    intent_id: str
    state: Literal["pending", "uploading", "completed", "failed", "aborted"]
    filename: str
    media_type: str
    size_bytes: int
    expires_at: datetime
    upload_url: str
    asset_id: str | None = None
    revision_id: str | None = None
