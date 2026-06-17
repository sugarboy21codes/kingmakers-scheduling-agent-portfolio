from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, Field, field_validator, model_validator


class RoleRequirement(BaseModel):
    """One role's staffing need within a shift, e.g. 2-3 cashiers."""

    role: str = Field(..., min_length=1, max_length=255)
    min: int = Field(..., gt=0)
    max: int = Field(..., gt=0)

    @model_validator(mode="after")
    def _check_bounds(self) -> "RoleRequirement":
        if self.max < self.min:
            raise ValueError("max must be greater than or equal to min")
        return self


class ShiftCreate(BaseModel):
    tenant_id: UUID
    name: str = Field(..., min_length=1, max_length=255)
    # At least one role requirement; each entry validates min > 0 and max >= min.
    role_requirements: list[RoleRequirement] = Field(..., min_length=1)
    start_datetime: datetime
    end_datetime: datetime


class ShiftUpdate(BaseModel):
    """Partial update — all fields optional; only provided fields are written."""

    name: str | None = Field(default=None, min_length=1, max_length=255)
    role_requirements: list[RoleRequirement] | None = None
    start_datetime: datetime | None = None
    end_datetime: datetime | None = None

    @field_validator("role_requirements")
    @classmethod
    def _validate_role_requirements(
        cls, value: list[RoleRequirement] | None
    ) -> list[RoleRequirement] | None:
        # When provided, validate like ShiftCreate: at least one entry (each
        # entry's min>0 / max>=min is enforced by the RoleRequirement model).
        if value is not None and len(value) == 0:
            raise ValueError("role_requirements must have at least one entry")
        return value


class ShiftResponse(BaseModel):
    id: UUID
    tenant_id: UUID
    name: str
    role_requirements: list[RoleRequirement]
    start_datetime: datetime
    end_datetime: datetime
    created_at: datetime
