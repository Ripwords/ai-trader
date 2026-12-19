from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.deps import get_opend, require_internal_bearer
from app.schemas.quote import KLineResponse, KLineType, OrderBook, OrderLimits, Snapshot
from app.services.opend import OpendAdapter, OpendError

router = APIRouter(
    prefix="/quote",
    tags=["quote"],
    dependencies=[Depends(require_internal_bearer)],
)


@router.get("/snapshot", response_model=Snapshot)
def snapshot(
    code: str = Query(..., examples=["US.NVDA"]),
    opend: OpendAdapter = Depends(get_opend),
) -> Snapshot:
    try:
        return opend.get_snapshot(code)
    except OpendError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


@router.get("/order-limits", response_model=OrderLimits)
def order_limits(
    code: str,
    trd_env: Literal["REAL", "SIMULATE"],
    acc_id: str = Query(..., pattern=r"^[0-9]+$"),
    price: float = Query(..., gt=0, allow_inf_nan=False),
    opend: OpendAdapter = Depends(get_opend),
) -> OrderLimits:
    try:
        return opend.order_limits(code=code, price=price, acc_id=acc_id, trd_env=trd_env)
    except OpendError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


@router.get("/order-book", response_model=OrderBook)
def order_book(
    code: str = Query(..., examples=["US.NVDA"]),
    num: int = Query(10, ge=1, le=50),
    opend: OpendAdapter = Depends(get_opend),
) -> OrderBook:
    try:
        return opend.get_order_book(code, num=num)
    except OpendError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


@router.get("/kline", response_model=KLineResponse)
def kline(
    code: str = Query(..., examples=["US.NVDA"]),
    ktype: KLineType = Query(..., examples=["1d"]),
    num: int = Query(60, ge=1, le=1000),
    opend: OpendAdapter = Depends(get_opend),
) -> KLineResponse:
    try:
        return opend.get_kline(code, ktype=ktype, num=num)
    except OpendError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


@router.get("/state")
def state(opend: OpendAdapter = Depends(get_opend)) -> dict[str, bool | str | int]:
    """OpenD reachability + login state. Never raises — returns reachable=False
    when OpenD is down so the UI can render a clear status indicator."""
    return opend.get_global_state()
