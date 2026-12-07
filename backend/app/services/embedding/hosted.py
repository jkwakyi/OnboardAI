"""The Real Embedding Client: the hosted Embedding API over HTTPS (ON-41).

ON-10 chose the provider - OpenAI `text-embedding-3-small`, 1536
dimensions - and merged the configuration and a one-shot check script. This
is the client the application itself uses.

It speaks the shape that endpoint defines: a POST carrying
`{"input": [...], "model": "..."}` with the key in an `Authorization`
header, answered with a `data` array of `{"index": n, "embedding": [...]}`.
`urllib` rather than a new dependency, and the same transport-injection
seam as `scripts/check_embedding_api.py`, so the whole of this file is
exercised by the test suite without a key and without network access.

Four things here are load-bearing and each has a test of its own:

* **Answers are put back in `index` order.** A client that trusted the
  array order would attach vectors to the wrong sections, and the result
  would not look like a bug - it would look like an assistant that cites
  the wrong paragraph with complete confidence.
* **The width is checked against `EMBEDDING_DIMENSIONS`.** The Vector
  Database collection is built for one width. ChromaDB would reject the
  first wrong vector anyway, but the message is clearer here and this
  catches a model change before anything has been written.
* **The key is redacted from anything raised or logged.** Providers echo
  request bodies back inside error payloads.
* **An upload's batch that fails for a reason worth retrying is sent
  again** (ON-74). Before that, one 503 part way through a handbook
  discarded the whole upload and an HR administrator re-uploaded a
  document that was fine. Only an upload retries - a client has to be
  asked for it by `for_upload`, and the question path (step 2 of the ask
  flow) never does, because the LLM Gateway gives that flow 20 seconds in
  total. What is and is not worth retrying is decided in `_refusal`
  below, which carries the reasoning.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from typing import Any

from app.config import Settings, get_settings
from app.services.embedding.provider import EmbeddingError, EmbeddingProvider

logger = logging.getLogger(__name__)

Transport = Callable[[urllib.request.Request, float], bytes]
Sleep = Callable[[float], None]

# An upload's batch that failed for a reason worth retrying is sent again
# after each of these pauses, so three attempts in all. Short on purpose:
# this runs inside the upload request an HR administrator is sitting in
# front of, and a long handbook is many batches, so a generous backoff on
# each of them adds up to a page that looks hung. `ATTEMPTS` is derived
# rather than written down twice, so the two cannot drift apart. Every
# other caller gets one attempt - see `HostedEmbeddingClient.for_upload`.
RETRY_PAUSES_SECONDS: tuple[float, ...] = (0.5, 1.0)
ATTEMPTS = len(RETRY_PAUSES_SECONDS) + 1

# The provider error codes that mean the account has no credit left, so
# that sending the batch again cannot help. A 429 is the one status that
# can mean either "slow down" or "there is no credit left", and only the
# body says which. `insufficient_quota` is the code OpenAI sends, and
# OpenAI is the provider ON-10 chose; `credit_balance_exhausted` is
# recognised alongside it for a provider that words it that way, though
# nothing this project has called has been seen sending it.
#
# These are matched **exactly**, and only against the fields of the body
# that carry a code rather than against its prose - see `error_codes`. A
# substring search over the whole body reads a word like "billing" out of
# a message about something transient and refuses to retry a failure that
# would have cleared, which is the opposite of what ON-74 is for.
#
# It is therefore best-effort, deliberately: a 429 whose body carries no
# code this recognises is treated as a rate limit and retried. That costs
# two short pauses when it really was an empty account, which is the
# cheaper mistake than abandoning an upload the provider would have taken.
OUT_OF_CREDIT_CODES = frozenset({"insufficient_quota", "credit_balance_exhausted"})


class TransientEmbeddingError(EmbeddingError):
    """A failure that may well not be there a second later.

    Not exported, and not raised past this file: the retry loop flattens
    it to a plain `EmbeddingError` once the attempts for a batch are
    spent. It is an `EmbeddingError` subclass anyway, so that a caller
    which only knows about `EmbeddingError` would still catch it if that
    flattening were ever removed.
    """


def redact(text: str, secret: str) -> str:
    """Remove the key from text that is about to be shown.

    Deliberately duplicated from `scripts/check_embedding_api.py` rather
    than shared: that script is a developer tool outside the application
    package, and a three-line guard is cheaper to repeat than an import
    that ties the two together.
    """
    if not secret:
        return text
    return text.replace(secret, "***")


def batched(texts: list[str], size: int) -> Iterator[list[str]]:
    """Walk `texts` in chunks of at most `size`."""
    if size < 1:
        raise ValueError("the batch size must be at least 1")
    for start in range(0, len(texts), size):
        yield texts[start : start + size]


def _is_number(value: Any) -> bool:
    """True for an int or a float, but not for a bool.

    `isinstance(True, int)` is True in Python, so without the second half
    of this a provider answering with a list of booleans would be accepted
    and stored as a vector of ones and zeros.
    """
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def read_embeddings(payload: Any, expected: int) -> list[list[float]]:
    """Pull `expected` vectors out of one response, in `index` order.

    Separate from the request so every malformed shape can be tested
    without calling anybody.
    """
    if not isinstance(payload, dict):
        raise EmbeddingError("the response was not a JSON object")

    data = payload.get("data")
    if not isinstance(data, list):
        raise EmbeddingError("the response has no 'data' array")
    if len(data) != expected:
        raise EmbeddingError(
            f"asked for {expected} vectors and got {len(data)}; a partial "
            f"answer cannot be matched back to the sections that were sent"
        )

    byindex: dict[int, list[float]] = {}
    for entry in data:
        if not isinstance(entry, dict):
            raise EmbeddingError("an entry of 'data' is not an object")

        index = entry.get("index")
        if not isinstance(index, int) or isinstance(index, bool):
            raise EmbeddingError("an entry of 'data' has no integer 'index'")
        if not 0 <= index < expected:
            raise EmbeddingError(f"'data' holds index {index}, which was not asked for")
        if index in byindex:
            raise EmbeddingError(f"'data' holds index {index} twice")

        vector = entry.get("embedding")
        if not isinstance(vector, list) or not vector:
            raise EmbeddingError(f"'data[{index}].embedding' is missing or empty")
        if not all(_is_number(number) for number in vector):
            raise EmbeddingError(f"'data[{index}].embedding' holds something that is not a number")

        byindex[index] = [float(number) for number in vector]

    # In the order the provider reported, not the order it happened to send.
    return [byindex[index] for index in range(expected)]


class HostedEmbeddingClient(EmbeddingProvider):
    """Calls the configured Embedding API over HTTPS.

    One attempt per batch as built. An upload asks for the retrying
    version with `for_upload`; nothing else does.

    `send` and `sleep` are injected for the tests. Nothing in the
    application passes either, so it gets the real `urlopen` and real
    pauses; the tests get a recorder and a clock that never waits, which
    is what keeps the retry tests fast and free of timing luck.
    """

    def __init__(
        self,
        settings: Settings | None = None,
        send: Transport | None = None,
        sleep: Sleep | None = None,
        retry_transient: bool = False,
    ) -> None:
        self._settings = settings or get_settings()
        self._send = send if send is not None else _send
        self._sleep = sleep if sleep is not None else time.sleep
        self._retry_transient = retry_transient

    def for_upload(self) -> HostedEmbeddingClient:
        """A copy that sends a batch again if the failure was worth it.

        Which failures count is `_refusal`'s business; how many goes they
        get is `RETRY_PAUSES_SECONDS`.

        Scoped to the upload path on purpose, and this is the whole of
        ON-74's first review finding. `embed` is also how an employee's
        question is embedded - step 2 of the ask flow - and the LLM
        Gateway gives that flow 20 seconds in total: retrying there would
        spend the backoff making an employee wait longer for the same HR
        fallback, which ON-74 never asked for. An upload has no such
        budget, and an HR administrator who has to re-upload a handbook
        loses minutes, so that is the one path that trades a pause for
        another go.

        A copy rather than a flag flipped in place: one upload asking must
        not make a shared instance retry for everybody.
        """
        if self._retry_transient:
            return self
        return HostedEmbeddingClient(
            self._settings,
            send=self._send,
            sleep=self._sleep,
            retry_transient=True,
        )

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []

        settings = self._settings
        try:
            key = settings.require_embedding_api_key()
        except RuntimeError as exc:
            # Nothing to send, so this is not an HTTPS failure. The message
            # already says how to fix it and is passed straight through.
            raise EmbeddingError(str(exc)) from None

        vectors: list[list[float]] = []
        for chunk in batched(texts, settings.embedding_batch_size):
            vectors.extend(self._embed_one_batch(chunk, key))

        self._check_widths(vectors)
        return vectors

    # --- one batch, with another go if an upload asked for one -----------

    def _embed_one_batch(self, texts: list[str], key: str) -> list[list[float]]:
        """Send one batch, trying again when the failure was worth it.

        One attempt unless `for_upload` asked for more, so the question
        path keeps the single attempt it had before ON-74.

        When there are more, they are spent per batch rather than around
        `embed`, because a batch is the unit that failed: starting the
        whole document again would re-send - and re-pay for - every batch
        that already worked.
        """
        attempts = ATTEMPTS if self._retry_transient else 1
        attempt = 0
        while True:
            attempt += 1
            try:
                return self._attempt_one_batch(texts, key)
            except TransientEmbeddingError as hiccup:
                if attempt >= attempts:
                    # Flattened to a plain EmbeddingError: once the last
                    # attempt is spent the caller's answer is the same
                    # either way.
                    raise EmbeddingError(_abandoned(hiccup, attempts)) from None
                pause = RETRY_PAUSES_SECONDS[attempt - 1]
                logger.warning(
                    "the Embedding API failed on attempt %d of %d (%s); trying again in %.1fs",
                    attempt,
                    attempts,
                    hiccup,
                    pause,
                )
                self._sleep(pause)

    def _attempt_one_batch(self, texts: list[str], key: str) -> list[list[float]]:
        request = self._build_request(texts, key)
        try:
            raw = self._send(request, self._settings.embedding_timeout_seconds)
        except urllib.error.HTTPError as exc:
            # First: HTTPError is a URLError, so the order of these
            # matters and a refusal must not be read as an outage.
            raise self._refusal(exc, key) from None
        except urllib.error.URLError as exc:
            # No answer at all, so nothing was spent and nothing about
            # this request is wrong - a reset connection or a DNS blip is
            # exactly what another go is for.
            raise TransientEmbeddingError(
                f"could not reach the Embedding API: {exc.reason}"
            ) from None
        except TimeoutError:
            raise TransientEmbeddingError(
                f"the Embedding API did not answer within "
                f"{self._settings.embedding_timeout_seconds} seconds"
            ) from None

        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise EmbeddingError(
                f"the Embedding API sent something that is not JSON: {exc}"
            ) from None

        return read_embeddings(payload, expected=len(texts))

    def _build_request(self, texts: list[str], key: str) -> urllib.request.Request:
        body = json.dumps({"input": texts, "model": self._settings.embedding_model}).encode("utf-8")
        return urllib.request.Request(
            self._settings.embedding_api_url,
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )

    def _refusal(self, exc: urllib.error.HTTPError, key: str) -> EmbeddingError:
        """One HTTP refusal, in the provider's own words, minus the key.

        Whether it is worth another go at all - a question only an
        upload's client ever acts on - is split like this:

        * **5xx, and 408**, are the provider's own end, and say nothing
          is wrong with this request. One more go costs a short pause and
          may save the HR administrator a whole second upload.
        * **429 is both.** A rate limit clears in a moment; an account
          with no credit left never does, and this project has already
          had the second one (ON-10). Only the body says which, so
          `out_of_credit` reads the body's error code rather than letting
          the status code decide - and when the body names no code it is
          treated as the rate limit, because being wrong that way costs
          two pauses rather than an upload.
        * **Every other 4xx is about this request** - the key, the URL,
          the model, the input. Sending it again would spend both pauses
          to be told the same thing while HR waits, so it fails now and
          says what it was, because somebody has to go and change
          something before any upload will work.
        """
        detail = _detail_of(exc)
        message = redact(
            f"the Embedding API answered {exc.code}.{_hint(exc.code, detail)} {detail}".strip(),
            key,
        )
        if _worth_trying_again(exc.code, detail):
            return TransientEmbeddingError(message)
        return EmbeddingError(message)

    def _check_widths(self, vectors: list[list[float]]) -> None:
        expected = self._settings.embedding_dimensions
        for position, vector in enumerate(vectors):
            if len(vector) != expected:
                raise EmbeddingError(
                    f"the Embedding API returned a {len(vector)}-dimension vector "
                    f"for text {position} but EMBEDDING_DIMENSIONS is {expected}. "
                    f"The Vector Database collection is built for one width, so "
                    f"these two have to agree - check EMBEDDING_MODEL."
                )


def _detail_of(exc: urllib.error.HTTPError) -> str:
    """The provider's own words for a refusal. Read once: it is a stream."""
    try:
        return exc.read().decode("utf-8", "replace").strip()
    except Exception:  # pragma: no cover - a body that cannot be read twice
        return ""


def _abandoned(hiccup: TransientEmbeddingError, attempts: int) -> str:
    """What to say once the attempts for a batch are spent.

    With one attempt - every path but an upload - this is the failure in
    the provider's own words and nothing else, which is exactly what it
    said before ON-74. With more, the count goes in, because "the
    provider broke three times running" and "the key is wrong" send
    somebody to different places.
    """
    if attempts == 1:
        return str(hiccup)
    return f"{hiccup} Tried {attempts} times, so the upload was abandoned."


def error_codes(detail: str) -> frozenset[str]:
    """The machine-readable codes in a refusal body, lowercased.

    A provider puts its code in `type` or `code`, either at the top level
    of the body or inside its `error` object; a body shaped
    `{"error": "<code>"}` carries it there instead. Those are the only
    places read, on purpose: a code field holds a code, while the
    neighbouring `message` holds a sentence written for a human, and a
    sentence about a transient outage can easily mention billing.

    A body that is not JSON, or that is JSON with no such field, yields
    nothing - and the caller then treats a 429 as a rate limit.
    """
    try:
        payload = json.loads(detail)
    except (ValueError, TypeError):
        return frozenset()
    if not isinstance(payload, dict):
        return frozenset()

    found: set[str] = set()
    holders = [payload]
    error = payload.get("error")
    if isinstance(error, dict):
        holders.append(error)
    elif isinstance(error, str):
        found.add(error.strip().lower())
    for holder in holders:
        for field in ("type", "code"):
            value = holder.get(field)
            if isinstance(value, str):
                found.add(value.strip().lower())
    return frozenset(found)


def out_of_credit(detail: str) -> bool:
    """Whether a 429 is an empty account rather than a rate limit.

    The symptom of the first is every question returning the HR fallback
    until somebody adds credit, so saying "the rate limit was hit" to an
    HR administrator's log would send them looking at the wrong thing.

    True only for an exact `OUT_OF_CREDIT_CODES` match in a code field.
    Anything else - including a body that merely talks about billing - is
    a rate limit as far as this is concerned, which is the answer that
    retries.
    """
    return bool(error_codes(detail) & OUT_OF_CREDIT_CODES)


def _worth_trying_again(code: int, detail: str) -> bool:
    """See `HostedEmbeddingClient._refusal`, which explains the split."""
    if code == 429:
        return not out_of_credit(detail)
    return code == 408 or 500 <= code <= 599


def _hint(code: int, detail: str) -> str:
    """The actionable half of a refusal, where there is one."""
    if code in (401, 403):
        return " The key may be wrong or revoked."
    if code == 429:
        if out_of_credit(detail):
            return " The account is out of credit, so trying again will not help."
        if error_codes(detail):
            return " The rate limit was hit."
        # No code to go on, so neither can be named as the one it was.
        # Both are, because an empty account is the expensive one to miss
        # and it looks exactly like this when the body is bare.
        return " The rate limit was hit, or the account is out of credit - no code was given."
    return ""


def retrying_for_upload(provider: EmbeddingProvider) -> EmbeddingProvider:
    """The provider an upload should embed with (ON-74).

    The one place in the application that turns the retry on - the
    Documents API calls it and nothing else does. Takes an already-chosen
    provider rather than choosing one, so this module does not import the
    selection that imports it - and so the caller stays ignorant of which
    provider it got, which is the arrangement the package promises. A
    provider that is not this client is returned untouched: the Mock
    embeds in process and has nothing to have a hiccup over.
    """
    if isinstance(provider, HostedEmbeddingClient):
        return provider.for_upload()
    return provider


def _send(request: urllib.request.Request, timeout: float) -> bytes:
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


__all__ = [
    "ATTEMPTS",
    "OUT_OF_CREDIT_CODES",
    "RETRY_PAUSES_SECONDS",
    "HostedEmbeddingClient",
    "Sleep",
    "Transport",
    "batched",
    "error_codes",
    "out_of_credit",
    "read_embeddings",
    "redact",
    "retrying_for_upload",
]
