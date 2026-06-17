from datetime import date, datetime
from enum import Enum
from uuid import UUID

from pydantic import BaseModel


class ScheduleStatus(str, Enum):
    draft = "draft"
    pending_approval = "pending_approval"
    approved = "approved"
    published = "published"


class ScheduleCreate(BaseModel):
    tenant_id: UUID
    week_start_date: date


class ScheduleResponse(BaseModel):
    id: UUID
    tenant_id: UUID
    week_start_date: date
    status: ScheduleStatus
    generated_at: datetime
    approved_at: datetime | None
    approved_by: UUID | None
    published_at: datetime | None
