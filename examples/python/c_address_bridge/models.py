"""Typed response models mirroring the API's JSON payloads."""

from __future__ import annotations

from typing import TypedDict


class Quote(TypedDict):
    estimatedFee: str
    expectedReceive: str
    feeBps: int
    rate: str


class FundingPrepareResult(TypedDict):
    unsignedXdr: str
    footprint: dict[str, str]
    fee: str
    sourceAddress: str
    targetAddress: str
    tokenAddress: str
    amount: str
    memo: str


class FundingResult(TypedDict):
    status: str
    hash: str


class TransactionStatus(TypedDict):
    status: str
    hash: str


class WidgetUrl(TypedDict):
    url: str


class CexWithdrawalResult(TypedDict):
    status: str
    withdrawalId: str
    exchangeTxId: str
    estimatedArrival: str
    fee: str


class HealthStatus(TypedDict):
    status: str
