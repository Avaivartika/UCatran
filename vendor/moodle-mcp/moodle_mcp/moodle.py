"""A thin client over Moodle's Web Services REST API.

Everything Moodle exposes to its mobile app goes through one endpoint,
`/webservice/rest/server.php`, with a `wstoken`, a `wsfunction` name and the
function's arguments. Arguments that are lists or dicts are flattened into
PHP's bracket notation (`courseids[0]=5`), which `_flatten` handles.
"""
from __future__ import annotations

import os
import tempfile
import time
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from .config import Settings


class LoginRequired(RuntimeError):
    """Raised when there is no token, or Moodle rejects the one we have."""

    def __init__(self, msg: str = ""):
        super().__init__(
            msg
            or "Not signed in to Moodle (or the token expired). Run the `moodle_login` tool "
            "(or `moodle-mcp login` in a terminal) and complete the university sign-in in the "
            "window that opens."
        )


class MoodleError(RuntimeError):
    """A web-service call returned a Moodle exception that isn't an auth problem."""

class MoodleTransportError(MoodleError):
    def __init__(self, message, *, retry=False, retry_after=None):
        super().__init__(message)
        self.retry = retry
        self.retry_after = retry_after


_AUTH_ERRORS = {"invalidtoken", "invalidlogin"}
_RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}


def response_status(response):
    status = response.status_code
    if 200 <= status < 300:
        return
    if status == 401 or response.is_redirect:
        raise LoginRequired()
    if status == 407:
        raise MoodleTransportError('代理需要认证，请检查系统代理设置。')
    retry_after = response.headers.get('Retry-After')
    delay = None
    if retry_after:
        try:
            delay = max(0, int(retry_after))
        except ValueError:
            try:
                delay = max(0, (parsedate_to_datetime(retry_after) - datetime.now(timezone.utc)).total_seconds())
            except (TypeError, ValueError, OverflowError):
                pass
    if status == 429:
        raise MoodleTransportError('Moodle 请求过于频繁，稍后自动重试。', retry=True, retry_after=delay if delay is not None else 30)
    if status in _RETRYABLE_STATUS:
        raise MoodleTransportError(f'Moodle 暂时无法响应（HTTP {status}）。', retry=True, retry_after=delay)
    raise MoodleError(f'Moodle 拒绝或未能处理请求（HTTP {status}）。')


def _flatten(data: Any, prefix: str = "") -> dict[str, str]:
    """Turn nested args into Moodle's flat bracket form, e.g.
    {"courseids": [5, 6]} -> {"courseids[0]": "5", "courseids[1]": "6"}.
    """
    out: dict[str, str] = {}
    if isinstance(data, dict):
        for key, value in data.items():
            name = f"{prefix}[{key}]" if prefix else str(key)
            out.update(_flatten(value, name))
    elif isinstance(data, (list, tuple)):
        for i, value in enumerate(data):
            out.update(_flatten(value, f"{prefix}[{i}]"))
    elif isinstance(data, bool):
        out[prefix] = "1" if data else "0"
    elif data is not None:
        out[prefix] = str(data)
    return out


class Moodle:
    def __init__(self, settings: Settings, token: str | None = None):
        self.settings = settings
        self._token = token if token is not None else self._load_token()
        if settings.proxy == 'UNSUPPORTED':
            raise MoodleTransportError('当前系统代理类型无法用于 Moodle 连接。')
        self._client = httpx.Client(
            timeout=httpx.Timeout(25, connect=6),
            proxy=None if settings.proxy in (None, 'DIRECT') else settings.proxy,
            trust_env=settings.proxy is None,
            follow_redirects=False, headers={"User-Agent": "moodle-mcp/0.1"},
        )
        self._site = None

    def _network_error(self, error):
        detail = str(error).lower()
        if 'certificate' in detail or 'ssl' in detail:
            return MoodleTransportError('Moodle TLS 证书验证失败，请检查系统时间、证书与代理。')
        if isinstance(error, httpx.ProxyError) or (isinstance(error, httpx.ConnectError) and self.settings.proxy not in (None, 'DIRECT')):
            return MoodleTransportError('Moodle 代理连接失败，请检查系统代理是否正在运行。')
        if isinstance(error, httpx.TimeoutException):
            return MoodleTransportError('Moodle 网络请求超时。', retry=True)
        if 'getaddrinfo' in detail or 'name resolution' in detail:
            return MoodleTransportError('无法解析 Moodle 地址，请检查 DNS。', retry=True)
        return MoodleTransportError('与 Moodle 的连接中断，请检查网络。', retry=isinstance(error, (httpx.NetworkError, httpx.RemoteProtocolError)))

    # --- token storage ---
    def _load_token(self) -> str:
        import json
        p = self.settings.token_path
        if not p.exists():
            return ""
        try:
            data = json.loads(p.read_text())
            return data.get("token", "") if data.get("base_url") == self.settings.base_url else ""
        except (json.JSONDecodeError, OSError):
            return ""

    @property
    def token(self) -> str:
        return self._token

    # --- the one call everything goes through ---
    def call(self, wsfunction: str, **args: Any) -> Any:
        if not self._token:
            raise LoginRequired()
        params = {
            "wstoken": self._token,
            "wsfunction": wsfunction,
            "moodlewsrestformat": "json",
        }
        params.update(_flatten(args))
        # Retry transport failures only for the connector's read operations.
        read_only = '_get_' in wsfunction or wsfunction.startswith('core_webservice_get_')
        for attempt in range(2):
            try:
                try:
                    resp = self._client.post(self.settings.ws_endpoint, data=params)
                except httpx.RequestError as error:
                    raise self._network_error(error) from None
                response_status(resp)
                try:
                    payload = resp.json()
                except ValueError:
                    raise MoodleTransportError('Moodle 返回了网页而非数据，请检查学校服务或网络登录页。') from None
                break
            except MoodleTransportError as error:
                if attempt or not read_only or not error.retry or (error.retry_after or 0) > 2:
                    raise
                time.sleep(max(.4, error.retry_after or 0))
        if isinstance(payload, dict) and payload.get("exception"):
            code = payload.get("errorcode", "")
            msg = str(payload.get("message", "Moodle error")).replace(self._token, '[redacted]')[:350]
            if code in _AUTH_ERRORS:
                raise LoginRequired()
            if code == 'sitemaintenance':
                raise MoodleTransportError('Moodle 正在维护，稍后自动重试。')
            raise MoodleError(f"{wsfunction}: {msg} ({code})")
        return payload

    # --- high-level helpers ---
    def site_info(self) -> dict:
        if self._site is None:
            self._site = self.call("core_webservice_get_site_info")
        return self._site

    def courses(self) -> list[dict]:
        """The user's enrolled courses (newest access first)."""
        me = self.site_info()
        cs = self.call("core_enrol_get_users_courses", userid=me["userid"])
        cs.sort(key=lambda c: c.get("lastaccess") or 0, reverse=True)
        return cs

    def course_contents(self, courseid: int) -> list[dict]:
        """Sections, each with its activity modules and any files they hold."""
        return self.call("core_course_get_contents", courseid=courseid)

    def upcoming(self, limit: int | None = 20) -> list[dict]:
        """Calendar action events, paginated within Moodle's 50-item page limit."""
        import time
        if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit < 1):
            raise ValueError("Event limit must be a positive integer")
        events, seen = [], set()
        start, cursor = int(time.time()), 0
        while limit is None or len(events) < limit:
            page_size = 50 if limit is None else min(50, limit - len(events))
            res = self.call(
                "core_calendar_get_action_events_by_timesort",
                timesortfrom=start, aftereventid=cursor, limitnum=page_size,
            )
            page = (res or {}).get("events", [])
            if not page:
                break
            fresh = [event for event in page if event["id"] not in seen]
            if not fresh:
                raise MoodleError("Calendar pagination did not advance; please retry sync")
            for event in fresh:
                if event["id"] not in seen:
                    seen.add(event["id"])
                    events.append(event)
            # Moodle's cursor is the last event, not a timestamp offset. This
            # preserves events with equal deadlines and non-monotonic IDs.
            cursor = page[-1]["id"]
            if len(page) < page_size:
                break
        return events if limit is None else events[:limit]

    def file_url(self, url: str) -> str:
        """Use the Web Service endpoint for token-authenticated Moodle files."""
        parsed = urlparse(url)
        path = parsed.path
        if path == '/pluginfile.php' or path.startswith('/pluginfile.php/'):
            path = '/webservice' + path
        query = [(key, value) for key, value in parse_qsl(parsed.query) if key.lower() not in ('token', 'wstoken')]
        query.append(('token', self._token))
        return urlunparse(parsed._replace(path=path, query=urlencode(query), fragment=''))

    def download(self, url: str, dest, max_bytes: int = 250 * 1024 * 1024) -> int:
        """Stream a Moodle file to `dest`; returns bytes written."""
        from pathlib import Path
        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        parsed, origin = urlparse(url), urlparse(self.settings.base_url)
        if parsed.scheme != 'https' or parsed.netloc != origin.netloc or not parsed.path.startswith(('/pluginfile.php/', '/webservice/pluginfile.php/')):
            raise MoodleError('只能下载当前 Moodle 站点的文件。')
        if not self._token:
            raise LoginRequired()
        written = 0
        temporary = None
        try:
            with self._client.stream("GET", self.file_url(url)) as r:
                if r.headers.get('cf-mitigated') == 'challenge' or r.status_code == 403:
                    raise MoodleError('Moodle 拒绝了应用内下载，可在 Moodle 页面下载。')
                if r.status_code == 404:
                    raise MoodleError('Moodle 找不到这个文件，请刷新课程清单。')
                if r.is_redirect:
                    raise MoodleError('Moodle 要求在浏览器中打开此文件。')
                response_status(r)
                if not r.headers.get('content-disposition') and 'text/html' in r.headers.get('content-type', '').lower() and not parsed.path.lower().endswith(('.html', '.htm')):
                    raise MoodleError('Moodle 返回了网页，可在 Moodle 页面下载。')
                with tempfile.NamedTemporaryFile(mode='wb', dir=dest.parent, suffix='.partial', delete=False) as fh:
                    temporary = Path(fh.name)
                    for chunk in r.iter_bytes():
                        written += len(chunk)
                        if written > max_bytes:
                            raise MoodleError('File exceeds download size limit')
                        fh.write(chunk)
            if os.name == 'nt':
                temporary.rename(dest)
            else:
                os.link(temporary, dest)
            return written
        except FileExistsError:
            raise MoodleError('目标文件已存在，请重新打开资料列表。') from None
        except httpx.RequestError as error:
            raise self._network_error(error) from None
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def find_course(self, course: str) -> dict:
        """Resolve a course by id, short name or a substring of its full name."""
        courses = self.courses()
        q = str(course).strip().lower()
        for c in courses:
            if str(c.get("id")) == q:
                return c
        for c in courses:
            if (c.get("shortname") or "").lower() == q:
                return c
        for c in courses:
            if q in (c.get("fullname") or "").lower() or q in (c.get("shortname") or "").lower():
                return c
        raise MoodleError(f"No enrolled course matches {course!r}.")
