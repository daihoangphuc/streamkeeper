"""Phan cap loi cho postprocess/recorder.

Truoc day workers nem RuntimeError bay bat cho MOI loi (ffmpeg that bai, treo,
thieu file...) nen khong the ra chinh sach retry phan biet "thieu segment" voi
"dia day". Cac lop o day de cho code co the phan loai khi xu ly.
"""
from __future__ import annotations


class PostprocessError(Exception):
    """Loi co nen trong luong postprocess (phan cha cho cac loi cu the)."""


class SubprocessTimeoutError(PostprocessError, RuntimeError):
    """Subprocess (ffmpeg/ffprobe) vuot qua tran thoi gian va da bi kill."""


class SubprocessFailedError(PostprocessError, RuntimeError):
    """Subprocess ket thuc voi returncode khac 0."""


class SubprocessMissingBinaryError(SubprocessFailedError):
    """Binary khong ton tai (vi du ffprobe khong duoc cai)."""


class MediaMissingError(PostprocessError):
    """File media can xu ly khong con tren dia."""
