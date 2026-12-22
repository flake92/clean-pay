"""Experimental held-subject preflight. Enabled only in this isolated adaptation."""
from contextvars import ContextVar

from sqlalchemy import text

from app.core.error_codes import ErrorCode
from app.core.exceptions import ConflictError

# Do not switch on in the application or infer global protection from a preflight.
fixture_gate_enabled: ContextVar[bool] = ContextVar("fixture_gate_enabled",default=False)


async def active_term_hold(uow,panel_id:int) -> bool:
    if not fixture_gate_enabled.get():
        return False
    return bool(await uow.session.scalar(text("""
        SELECT EXISTS(SELECT 1 FROM cp_intent_lab.journal
                      WHERE panel_id=:panel AND state IN ('RESERVED','REVIEW'))
    """),{"panel":panel_id}))


async def refuse_active_hold(uow,panel_id:int) -> None:
    if await active_term_hold(uow,panel_id):
        raise ConflictError(
            "A subscription term is still being reconciled",
            code=ErrorCode.SUBSCRIPTION_RENEWAL_RECONCILIATION_REQUIRED,
        )
