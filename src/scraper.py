import arxiv
import logging
import random
import re
import time
import requests
from datetime import date, timedelta, datetime, timezone
from email.utils import parsedate_to_datetime
from typing import List, Dict, Optional, Any
from xml.etree import ElementTree
from urllib.parse import parse_qs, urlparse

# Configure logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')

USER_AGENT = (
    "Robotics-Paper-Daily/1.0 "
    "(+https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io) "
    "arxiv.py/4.0.1"
)
OAI_ENDPOINTS = (
    "https://oaipmh.arxiv.org/oai",
    "https://export.arxiv.org/oai2",
)
OAI_NS = "{http://www.openarchives.org/OAI/2.0/}"
ARXIV_RAW_NS = "{http://arxiv.org/OAI/arXivRaw/}"
OAI_DELAY_SECONDS = 3.5
MAX_OAI_PAGES = 60
_PHYSICS_ARCHIVES = frozenset({
    "astro-ph", "cond-mat", "gr-qc", "hep-ex", "hep-lat", "hep-ph",
    "hep-th", "math-ph", "nlin", "nucl-ex", "nucl-th", "physics", "quant-ph",
})

# Process-scoped circuit breaker: once /api/query fails (e.g., Cloud Armor 403
# or search-backend degradation), remaining categories in the same run go
# directly to arXiv's official OAI-PMH harvesting endpoint.
_api_query_unavailable = False


def reset_api_circuit_breaker() -> None:
    global _api_query_unavailable
    _api_query_unavailable = False


class ArxivFetchError(RuntimeError):
    """The arXiv client failed, as distinct from a valid empty result set."""


class ArxivDeferred(ArxivFetchError):
    """The endpoint needs a cooldown that must survive this process."""

    def __init__(self, reason: str, retry_at: datetime):
        super().__init__(reason)
        if retry_at.tzinfo is None:
            raise ValueError("retry_at must include a timezone")
        self.retry_at = retry_at.astimezone(timezone.utc)


def _date_window(specified_date: date) -> tuple[datetime, datetime]:
    end = datetime.combine(specified_date, datetime.min.time(), tzinfo=timezone.utc) - timedelta(hours=6)
    start = end - timedelta(days=1)
    return start, end


def build_query(category: str, specified_date: date) -> str:
    """Keep the established report date window unchanged."""
    start, end = _date_window(specified_date)
    return f"cat:{category} AND submittedDate:[{start:%Y%m%d%H%M} TO {end:%Y%m%d%H%M}]"


def _validate_atom(content: bytes) -> tuple[int, int, list[str]]:
    atom = "{http://www.w3.org/2005/Atom}"
    total_tag = "{http://a9.com/-/spec/opensearch/1.1/}totalResults"
    try:
        root = ElementTree.fromstring(content)
        totals = root.findall(total_tag)
        if root.tag != atom + "feed" or len(totals) != 1:
            raise ValueError("missing Atom feed or totalResults")
        total = int(totals[0].text)
        starts = root.findall("{http://a9.com/-/spec/opensearch/1.1/}startIndex")
        if len(starts) != 1:
            raise ValueError("missing startIndex")
        start = int(starts[0].text)
        entries = root.findall(atom + "entry")
        if total < 0 or start < 0 or start + len(entries) > total or (total == 0 and entries) or (total > 0 and not entries):
            raise ValueError("inconsistent totalResults and entries")
        if any("/api/errors" in (entry.findtext(atom + "id") or "") for entry in entries):
            raise ValueError("arXiv error feed")
        # arxiv's parser silently skips entries with missing IDs or dates.
        # Reject such a page before it can become an empty/partial snapshot.
        for entry in entries:
            if not (entry.findtext(atom + "id") or "").strip():
                raise ValueError("entry missing id")
            for field in ("published", "updated"):
                value = entry.findtext(atom + field)
                if not value:
                    raise ValueError(f"entry missing {field}")
                datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        return total, start, [entry.findtext(atom + "id").strip() for entry in entries]
    except (ElementTree.ParseError, TypeError, ValueError) as error:
        raise ArxivFetchError(f"Invalid arXiv Atom response: {error}") from error


def _retry_after_seconds(value: Optional[str], now: Optional[datetime] = None) -> float:
    if not value:
        return 0.0
    try:
        return max(0.0, float(int(value)))
    except (ValueError, OverflowError):
        try:
            retry_at = parsedate_to_datetime(value)
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=timezone.utc)
            return max(0.0, (retry_at - (now or datetime.now(timezone.utc))).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return 0.0


class _ArxivSession(requests.Session):
    """Retry complete page requests without restarting arxiv's pagination."""

    MAX_ATTEMPTS = 5
    RETRY_BUDGET_SECONDS = 15 * 60
    CONNECT_TIMEOUT = 10
    READ_TIMEOUT = 90
    RETRY_STATUSES = {406, 408, 429, 500, 502, 503, 504}
    COOLDOWN_SECONDS = 2 * 60 * 60

    def __init__(
        self,
        validate_feed=False,
        result_limit=None,
        max_attempts=None,
        retry_budget_seconds=None,
    ):
        super().__init__()
        self.headers["User-Agent"] = USER_AGENT
        self.validate_feed = validate_feed
        self.result_limit = result_limit
        self._max_attempts = max_attempts
        self._retry_budget_seconds = retry_budget_seconds
        self.reset_pages()

    def reset_pages(self):
        self.total_results = None
        self.entry_ids = set()

    def _record_page(self, content, url):
        total, start, entry_ids = _validate_atom(content)
        if self.result_limit is not None and total > self.result_limit:
            raise ArxivFetchError(
                f"arXiv query has {total} results, exceeding max_results={self.result_limit}; "
                "refusing to save a truncated category snapshot."
            )
        requested_start = int(parse_qs(urlparse(url).query).get("start", ["0"])[0])
        if start != requested_start or start != len(self.entry_ids):
            raise ArxivFetchError("arXiv pagination startIndex does not match the requested complete sequence")
        if self.total_results is not None and total != self.total_results:
            raise ArxivFetchError("arXiv totalResults changed during pagination; category is incomplete")
        if len(set(entry_ids)) != len(entry_ids) or self.entry_ids.intersection(entry_ids):
            raise ArxivFetchError("arXiv pagination repeated paper IDs; category is incomplete")
        self.total_results = total
        self.entry_ids.update(entry_ids)

    def request(self, method, url, **kwargs):
        if method.upper() != "GET":
            return super().request(method, url, **kwargs)

        max_attempts = self.MAX_ATTEMPTS if self._max_attempts is None else self._max_attempts
        retry_budget = (
            self.RETRY_BUDGET_SECONDS
            if self._retry_budget_seconds is None
            else self._retry_budget_seconds
        )
        deadline = time.monotonic() + retry_budget
        last_error = None
        last_reason = "no response"
        stop_reason = "retry limit reached"
        attempts_made = 0
        saw_rate_limit = False
        server_retry_at = datetime.now(timezone.utc)
        long_server_cooldown = False
        for attempt in range(1, max_attempts + 1):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                stop_reason = "retry budget exhausted"
                break
            kwargs["timeout"] = (
                min(self.CONNECT_TIMEOUT, remaining),
                min(self.READ_TIMEOUT, remaining),
            )
            # requests reads the body here too, so body timeouts are retried.
            kwargs["stream"] = False
            attempts_made = attempt
            started = time.monotonic()
            retry_after = 0.0
            try:
                response = super().request(method, url, **kwargs)
            except (requests.Timeout, requests.ConnectionError) as error:
                last_error = error
                last_reason = type(error).__name__
                logging.warning(
                    "arXiv transport error %s (request %s/%s, %.1fs).",
                    last_reason, attempt, max_attempts, time.monotonic() - started,
                )
            else:
                if response.status_code not in self.RETRY_STATUSES:
                    logging.info(
                        "arXiv HTTP %s (request %s/%s, %.1fs, cache=%r).",
                        response.status_code, attempt, max_attempts,
                        time.monotonic() - started, response.headers.get("X-Cache"),
                    )
                    if response.status_code == 200 and self.validate_feed:
                        try:
                            self._record_page(response.content, url)
                        except ArxivFetchError:
                            response.close()
                            raise
                    return response
                last_reason = f"HTTP {response.status_code}"
                saw_rate_limit = saw_rate_limit or response.status_code == 429
                last_error = requests.HTTPError(last_reason, response=response)
                retry_after = _retry_after_seconds(response.headers.get("Retry-After"))
                server_retry_at = max(
                    server_retry_at,
                    datetime.now(timezone.utc) + timedelta(seconds=retry_after),
                )
                logging.warning(
                    "arXiv %s (request %s/%s, %.1fs, retry_after=%r, "
                    "content_type=%r, cache=%r, body=%r).",
                    last_reason, attempt, max_attempts,
                    time.monotonic() - started, response.headers.get("Retry-After"),
                    response.headers.get("Content-Type"), response.headers.get("X-Cache"),
                    response.content[:200].decode("utf-8", errors="replace"),
                )
                response.close()

            if attempt == max_attempts:
                break
            backoff = min(60 * 2 ** (attempt - 1), 300) + random.uniform(0, 10)
            wait = max(backoff, retry_after)
            if wait >= deadline - time.monotonic():
                stop_reason = f"required cooldown {wait:.1f}s exceeds remaining retry budget"
                long_server_cooldown = retry_after > 0
                break
            logging.info("Waiting %.1fs before retrying the same arXiv page...", wait)
            time.sleep(wait)

        reason = (
            f"arXiv request failed after {attempts_made} attempts: "
            f"{last_reason}; {stop_reason}. Try again later."
        )
        if saw_rate_limit or long_server_cooldown or server_retry_at > datetime.now(timezone.utc):
            retry_at = max(
                server_retry_at,
                datetime.now(timezone.utc) + timedelta(seconds=self.COOLDOWN_SECONDS),
            )
            raise ArxivDeferred(reason, retry_at) from last_error
        raise ArxivFetchError(reason) from last_error


def _oai_set_for_category(category: str) -> str:
    prefix = category.split(".", 1)[0]
    group = "physics" if prefix in _PHYSICS_ARCHIVES else prefix
    return f"{group}:{category.replace('.', ':')}"


def _parse_oai_authors(raw_authors: str) -> List[str]:
    cleaned = raw_authors or ""
    while True:
        stripped = re.sub(r"\s*\([^()]*\)", "", cleaned)
        if stripped == cleaned:
            break
        cleaned = stripped
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return []
    parts = re.split(r",\s+and\s+|,\s*|\s+and\s+", cleaned)
    return [part.strip() for part in parts if part.strip()]


def _parse_oai_page(content: bytes, *, is_first_page: bool) -> tuple[List[tuple[str, Dict[str, Any]]], Optional[str]]:
    try:
        root = ElementTree.fromstring(content)
        if root.tag != OAI_NS + "OAI-PMH":
            raise ValueError("missing OAI-PMH root element")
        errors = root.findall(OAI_NS + "error")
        if errors:
            codes = [err.attrib.get("code", "unknown") for err in errors]
            if codes == ["noRecordsMatch"] and is_first_page:
                return [], None
            raise ValueError(f"OAI-PMH error ({', '.join(codes)})")
        list_records = root.find(OAI_NS + "ListRecords")
        if list_records is None:
            raise ValueError("missing ListRecords element")
        record_elements = list_records.findall(OAI_NS + "record")
        if not record_elements:
            raise ValueError("ListRecords page contains no record elements")

        parsed: List[tuple[str, Dict[str, Any]]] = []
        for record in record_elements:
            header = record.find(OAI_NS + "header")
            if header is not None and header.attrib.get("status") == "deleted":
                continue
            metadata = record.find(OAI_NS + "metadata")
            raw = metadata.find(ARXIV_RAW_NS + "arXivRaw") if metadata is not None else None
            if raw is None:
                raise ValueError("active OAI record missing arXivRaw metadata")

            arxiv_id = (raw.findtext(ARXIV_RAW_NS + "id") or "").strip()
            title_raw = (raw.findtext(ARXIV_RAW_NS + "title") or "").strip()
            abstract_raw = raw.findtext(ARXIV_RAW_NS + "abstract")
            categories_raw = (raw.findtext(ARXIV_RAW_NS + "categories") or "").strip()
            authors_raw = raw.findtext(ARXIV_RAW_NS + "authors") or ""
            version_els = raw.findall(ARXIV_RAW_NS + "version")
            if not arxiv_id or not title_raw or abstract_raw is None or not categories_raw or not version_els:
                raise ValueError(f"incomplete arXivRaw record ({arxiv_id or 'unknown'})")

            versions: List[tuple[int, str, datetime]] = []
            for ver_el in version_els:
                ver_tag = (ver_el.attrib.get("version") or "").strip()
                match = re.fullmatch(r"v([1-9]\d*)", ver_tag)
                date_text = (ver_el.findtext(ARXIV_RAW_NS + "date") or "").strip()
                if not match or not date_text:
                    raise ValueError(f"invalid version metadata in {arxiv_id}")
                ver_dt = parsedate_to_datetime(date_text)
                if ver_dt.tzinfo is None:
                    ver_dt = ver_dt.replace(tzinfo=timezone.utc)
                else:
                    ver_dt = ver_dt.astimezone(timezone.utc)
                versions.append((int(match.group(1)), ver_tag, ver_dt))

            versions.sort(key=lambda item: item[0])
            if versions[0][0] != 1:
                raise ValueError(f"missing v1 submission timestamp in {arxiv_id}")

            authors = _parse_oai_authors(authors_raw)
            if not authors:
                raise ValueError(f"missing authors in {arxiv_id}")

            published_date = versions[0][2]
            latest_v_tag, updated_date = versions[-1][1], versions[-1][2]
            parsed.append((
                arxiv_id,
                {
                    "title": re.sub(r"\s+", " ", title_raw).strip(),
                    "summary": abstract_raw.strip(),
                    "url": f"http://arxiv.org/abs/{arxiv_id}{latest_v_tag}",
                    "published_date": published_date,
                    "updated_date": updated_date,
                    "categories": categories_raw.split(),
                    "authors": authors,
                },
            ))

        token_el = list_records.find(OAI_NS + "resumptionToken")
        next_token = (token_el.text or "").strip() if token_el is not None else ""
        return parsed, (next_token or None)
    except (ElementTree.ParseError, TypeError, ValueError, OverflowError) as error:
        raise ArxivFetchError(f"Invalid arXiv OAI-PMH response: {error}") from error


def fetch_oai_papers(
    category: str = "cs.CV",
    max_results: int = 2000,
    specified_date: Optional[date] = None,
) -> List[Dict[str, Any]]:
    """Harvest complete category metadata via arXiv's official OAI-PMH v2.0 API."""
    if type(max_results) is not int or max_results <= 0:
        raise ValueError("max_results must be a positive integer")
    if specified_date is None:
        specified_date = datetime.now(timezone.utc).date()

    start, end = _date_window(specified_date)
    from_date = start.date().isoformat()
    today_utc = datetime.now(timezone.utc).date()
    # Recent replacements update OAI datestamp; omit 'until' for recent dates so
    # papers updated after initial announcement are never missed.
    until_date = (
        (specified_date + timedelta(days=21)).isoformat()
        if (today_utc - specified_date).days > 21
        else None
    )
    oai_set = _oai_set_for_category(category)

    last_error: Optional[Exception] = None
    deferred_retry_at: Optional[datetime] = None
    saw_edge_block = False

    for index, endpoint in enumerate(OAI_ENDPOINTS):
        if index > 0:
            time.sleep(OAI_DELAY_SECONDS)
        logging.info(
            "Harvesting %s for %s via OAI-PMH (%s, set=%s, from=%s, until=%s)...",
            category, specified_date.isoformat(), endpoint, oai_set, from_date, until_date or "open",
        )
        by_id: Dict[str, Dict[str, Any]] = {}
        try:
            with _ArxivSession(validate_feed=False) as session:
                token: Optional[str] = None
                for page in range(1, MAX_OAI_PAGES + 1):
                    if token is None:
                        params: Dict[str, str] = {
                            "verb": "ListRecords",
                            "metadataPrefix": "arXivRaw",
                            "set": oai_set,
                            "from": from_date,
                        }
                        if until_date is not None:
                            params["until"] = until_date
                    else:
                        params = {"verb": "ListRecords", "resumptionToken": token}

                    response = session.get(endpoint, params=params)
                    try:
                        status = response.status_code
                        body = response.content
                        retry_header = response.headers.get("Retry-After")
                    finally:
                        response.close()

                    if status != 200:
                        if status == 403:
                            saw_edge_block = True
                            retry_secs = _retry_after_seconds(retry_header)
                            candidate = datetime.now(timezone.utc) + timedelta(
                                seconds=max(retry_secs, _ArxivSession.COOLDOWN_SECONDS)
                            )
                            deferred_retry_at = (
                                candidate if deferred_retry_at is None else max(deferred_retry_at, candidate)
                            )
                        raise ArxivFetchError(f"OAI-PMH HTTP {status} from {endpoint}")

                    records, token = _parse_oai_page(body, is_first_page=(page == 1))
                    for arxiv_id, paper in records:
                        if category in paper["categories"] and start <= paper["published_date"] <= end:
                            by_id[arxiv_id] = paper
                            if len(by_id) > max_results:
                                raise ArxivFetchError(
                                    f"arXiv OAI-PMH query exceeded max_results={max_results} for {category}; "
                                    "refusing to save a truncated category snapshot."
                                )

                    if token is None:
                        papers = sorted(
                            by_id.values(),
                            key=lambda item: item["published_date"],
                            reverse=True,
                        )
                        logging.info(
                            "Successfully fetched %s papers submitted on %s from %s via OAI-PMH (%s).",
                            len(papers), specified_date.isoformat(), category, endpoint,
                        )
                        return papers

                    if page == MAX_OAI_PAGES:
                        raise ArxivFetchError(
                            f"OAI-PMH pagination exceeded {MAX_OAI_PAGES} pages for {category}"
                        )
                    time.sleep(OAI_DELAY_SECONDS)

        except ArxivDeferred as error:
            last_error = error
            deferred_retry_at = (
                error.retry_at
                if deferred_retry_at is None
                else max(deferred_retry_at, error.retry_at)
            )
            logging.warning("OAI-PMH endpoint %s requested cooldown: %s", endpoint, error)
        except ArxivFetchError as error:
            if "exceeded max_results=" in str(error):
                raise
            last_error = error
            logging.warning("OAI-PMH endpoint %s failed for %s: %s", endpoint, category, error)

    reason = str(last_error) if last_error is not None else f"OAI-PMH fetch failed for {category}"
    if deferred_retry_at is not None or saw_edge_block:
        retry_at = deferred_retry_at or (
            datetime.now(timezone.utc) + timedelta(seconds=_ArxivSession.COOLDOWN_SECONDS)
        )
        raise ArxivDeferred(reason, retry_at) from last_error
    raise ArxivFetchError(reason) from last_error


def _fetch_atom_papers(
    category: str,
    max_results: int,
    specified_date: date,
    *,
    fast_failover: bool = False,
) -> List[Dict[str, Any]]:
    query = build_query(category, specified_date)
    logging.info(f"Using arXiv query: {query}")

    # HTTP recovery belongs to the session, not a second client retry loop.
    client = arxiv.Client(
        page_size=100,
        delay_seconds=10.0,
        num_retries=0,
    )
    search = arxiv.Search(
        query=query,
        max_results=max_results,
        sort_by=arxiv.SortCriterion.SubmittedDate
    )

    # arxiv 4.0.1 has no public session/timeout argument; keep parsing in arxiv.
    client._session.close()
    session_max_attempts = 2 if fast_failover else None
    with _ArxivSession(
        validate_feed=True,
        result_limit=max_results,
        max_attempts=session_max_attempts,
    ) as session:
        client._session = session
        max_attempts = 2 if fast_failover else 3
        required_empty_confirmations = 2 if fast_failover else 3
        consecutive_empty_results = 0
        for attempt in range(1, max_attempts + 1):
            session.reset_pages()
            papers: List[Dict[str, Any]] = []
            try:
                results = client.results(search)
                for result in results:
                    papers.append({
                        'title': result.title,
                        'summary': result.summary.strip(),
                        'url': result.entry_id,
                        'published_date': result.published,
                        'updated_date': result.updated,
                        'categories': result.categories,
                        'authors': [author.name for author in result.authors],
                    })
                if session.total_results is not None and len(papers) != session.total_results:
                    raise ArxivFetchError(
                        f"arXiv category is incomplete: parsed {len(papers)} of "
                        f"{session.total_results} reported results."
                    )
                if papers:
                    logging.info(f"Successfully fetched {len(papers)} papers submitted on {specified_date.strftime('%Y-%m-%d')} from {category}.")
                    return papers
                consecutive_empty_results += 1
                if consecutive_empty_results == required_empty_confirmations:
                    logging.info(
                        "Confirmed an empty arXiv result for %s after %s consecutive responses.",
                        category,
                        required_empty_confirmations,
                    )
                    return []
                logging.warning(
                    "arXiv returned an empty first page; confirming it is not transient "
                    f"(confirmation {consecutive_empty_results}/"
                    f"{required_empty_confirmations}, attempt {attempt}/{max_attempts})."
                )

            except arxiv.UnexpectedEmptyPageError as e:
                consecutive_empty_results = 0
                logging.warning(
                    "arXiv returned an unexpected empty page "
                    f"(attempt {attempt}/{max_attempts}): {e}"
                )
            except ArxivFetchError:
                raise
            except arxiv.HTTPError as e:
                raise ArxivFetchError(f"arXiv HTTP request failed for {category}: {e}") from e
            except Exception as e:
                raise ArxivFetchError(
                    f"Unexpected arXiv client failure for {category}: {type(e).__name__}"
                ) from e

            if attempt < max_attempts:
                wait = 30 * attempt
                logging.info(f"Waiting {wait}s before confirming arXiv results...")
                time.sleep(wait)

    raise ArxivFetchError(
        f"arXiv fetch failed after {max_attempts} attempts for {category}."
    )


def fetch_cv_papers(
    category: str = 'cs.CV',
    max_results: int = 2000,
    specified_date: Optional[date] = None,
    *,
    fallback_to_oai: bool = False,
) -> List[Dict[str, Any]]:
    """Fetches papers from the specified category submitted on arXiv for a given date.

    Args:
        category (str): The arXiv category (e.g., 'cs.CV', 'cs.AI').
        max_results (int): The maximum number of results to retrieve.
        specified_date (Optional[date]): The specific date to fetch papers for (UTC).
                                         Defaults to today UTC date.
        fallback_to_oai (bool): When True, automatically fail over to arXiv's
                                official OAI-PMH v2.0 harvesting API if /api/query
                                is blocked (e.g. Cloud Armor 403), rate-limited, or
                                unavailable, tripping a per-run circuit breaker.

    Returns:
        List[Dict[str, Any]]: A list of dictionaries, where each dictionary contains
                              the 'title', 'summary', 'url', 'published_date',
                              'updated_date', 'categories', and 'authors' of a paper.
                              Returns an empty list only when the query succeeds
                              and no papers are found.

    Raises:
        ArxivFetchError: The arXiv client failed after bounded retries.
    """
    global _api_query_unavailable
    if type(max_results) is not int or max_results <= 0:
        raise ValueError("max_results must be a positive integer")
    if specified_date is None:
        # Default to today (UTC)
        specified_date = datetime.now(timezone.utc).date()
        logging.info(f"No date specified, defaulting to {specified_date.strftime('%Y-%m-%d')} UTC.")
    else:
        logging.info(f"Fetching papers for specified date: {specified_date.strftime('%Y-%m-%d')} UTC.")

    if fallback_to_oai and _api_query_unavailable:
        logging.info(
            "arXiv /api/query circuit breaker active in this run; harvesting %s via OAI-PMH directly.",
            category,
        )
        return fetch_oai_papers(
            category=category,
            max_results=max_results,
            specified_date=specified_date,
        )

    try:
        return _fetch_atom_papers(
            category=category,
            max_results=max_results,
            specified_date=specified_date,
            fast_failover=fallback_to_oai,
        )
    except ArxivFetchError as error:
        if not fallback_to_oai or "exceeding max_results=" in str(error):
            raise
        _api_query_unavailable = True
        logging.warning(
            "arXiv /api/query failed for %s (%s); tripping circuit breaker and "
            "falling back to official OAI-PMH harvesting.",
            category, error,
        )
        return fetch_oai_papers(
            category=category,
            max_results=max_results,
            specified_date=specified_date,
        )


if __name__ == '__main__':
    logging.info("Starting arXiv paper fetching example...")
    example_date = date.today() - timedelta(days=2)

    logging.info(f"Fetching papers for {example_date.strftime('%Y-%m-%d')}...")
    latest_papers = fetch_cv_papers(
        category='cs.RO',
        max_results=500,
        specified_date=example_date,
        fallback_to_oai=True,
    )

    if latest_papers:
        logging.info(f"--- Found {len(latest_papers)} Papers ---")
        for i, paper in enumerate(latest_papers):
            print(f"{i+1}. {paper['title']}. published_date: {paper['published_date']}.")
    else:
        print(f"No papers found for {example_date} or an error occurred.")
