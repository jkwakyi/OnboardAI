"""The Real Embedding Client (ON-41).

Every test here injects the transport, so the suite needs no key, costs
nothing and passes offline. What it is actually checking is that a
provider behaving badly - reordering its answers, returning a short list,
changing the vector width, echoing the key back inside an error - is
caught here rather than written into the Vector Database.
"""

import io
import json
import urllib.error
import urllib.request

import pytest

from app.config import Settings
from app.services.embedding.client import embed_question
from app.services.embedding.hosted import (
    ATTEMPTS,
    RETRY_PAUSES_SECONDS,
    HostedEmbeddingClient,
    batched,
    error_codes,
    read_embeddings,
    redact,
    retrying_for_upload,
)
from app.services.embedding.mock import MockEmbedder
from app.services.embedding.provider import EmbeddingError
from app.services.embedding.selection import get_provider

KEY = "sk-test-not-a-real-key"


def settings_for(**overrides) -> Settings:
    base = {
        "embedding_provider": "openai",
        "embedding_api_url": "https://embeddings.test/v1/embeddings",
        "embedding_model": "text-embedding-3-small",
        "embedding_dimensions": 3,
        "embedding_batch_size": 64,
        "embedding_timeout_seconds": 9.5,
        "embedding_api_key": KEY,
    }
    base.update(overrides)
    return Settings(**base)


class Recorder:
    """A transport that records what it was given and replies as told."""

    def __init__(self, replies=None, width=3):
        self.requests: list[urllib.request.Request] = []
        self.timeouts: list[float] = []
        self.replies = replies
        self.width = width

    def __call__(self, request, timeout):
        self.requests.append(request)
        self.timeouts.append(timeout)
        if self.replies is not None:
            reply = self.replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply
        count = len(json.loads(request.data)["input"])
        return payload([[float(index)] * self.width for index in range(count)])

    @property
    def bodies(self) -> list[dict]:
        return [json.loads(request.data) for request in self.requests]


def payload(vectors, indices=None) -> bytes:
    """A provider reply carrying `vectors`."""
    if indices is None:
        indices = range(len(vectors))
    data = [
        {"index": index, "embedding": vector}
        for index, vector in zip(indices, vectors, strict=True)
    ]
    return json.dumps({"data": data, "model": "text-embedding-3-small"}).encode("utf-8")


def http_error(code: int, body: str) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "https://embeddings.test/v1/embeddings", code, "refused", {}, io.BytesIO(body.encode())
    )


def http_errors(code: int, body: str, times: int) -> list[urllib.error.HTTPError]:
    """`times` separate refusals, each with a body of its own.

    Never `[http_error(code, body)] * times`. That is one object handed
    out repeatedly, and its body is a stream the client reads once - so
    the second attempt would be classified on an empty body and a test
    about which 429 it was would pass for the wrong reason. It did:
    writing `* ATTEMPTS` is how the "a rate limit says it was the rate
    limit" test first went green.
    """
    return [http_error(code, body) for _ in range(times)]


class Pauses:
    """The injected sleep, which records instead of waiting.

    The retry loop runs inside the upload request an HR administrator is
    waiting on, so the pauses are real seconds in production. A test that
    actually slept them would add 1.5 seconds per exhausted-retry case and
    would be timing-dependent for nothing: what matters is how long it
    asked to wait, which is exactly what this records.
    """

    def __init__(self) -> None:
        self.seconds: list[float] = []

    def __call__(self, seconds: float) -> None:
        self.seconds.append(seconds)


def client_with(transport, pauses=None, **overrides) -> HostedEmbeddingClient:
    """The client as `get_provider` builds it: one attempt per batch.

    This is what the question path gets (step 2 of the ask flow), so the
    tests that use it are also the tests that a question is not retried.
    """
    return HostedEmbeddingClient(
        settings_for(**overrides), send=transport, sleep=pauses or Pauses()
    )


def upload_client_with(transport, pauses=None, **overrides) -> HostedEmbeddingClient:
    """The client as an upload gets it (ON-74): a hiccup is sent again."""
    return client_with(transport, pauses, **overrides).for_upload()


# --- the request -------------------------------------------------------


def test_it_posts_to_the_configured_endpoint():
    sent = Recorder()
    client_with(sent).embed(["hello"])

    assert sent.requests[0].full_url == "https://embeddings.test/v1/embeddings"
    assert sent.requests[0].method == "POST"


def test_it_sends_the_texts_and_the_configured_model():
    sent = Recorder()
    client_with(sent).embed(["one", "two"])

    assert sent.bodies[0] == {"input": ["one", "two"], "model": "text-embedding-3-small"}


def test_it_sends_the_key_as_a_bearer_token():
    sent = Recorder()
    client_with(sent).embed(["hello"])

    assert sent.requests[0].get_header("Authorization") == f"Bearer {KEY}"


def test_it_applies_the_configured_timeout():
    sent = Recorder()
    client_with(sent).embed(["hello"])

    assert sent.timeouts == [9.5]


def test_no_texts_means_no_request_at_all():
    sent = Recorder()

    assert client_with(sent).embed([]) == []
    assert sent.requests == []


def test_a_missing_key_is_refused_before_anything_is_sent():
    sent = Recorder()
    client = client_with(sent, embedding_api_key=None)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    # The message from `require_embedding_api_key`, which says where to put
    # it - passed through rather than replaced with something vaguer.
    assert "EMBEDDING_API_KEY is not set" in str(refused.value)
    assert ".env" in str(refused.value)
    assert sent.requests == []


# --- batching ----------------------------------------------------------


def test_it_sends_several_batches_rather_than_one_huge_request():
    sent = Recorder()
    client_with(sent, embedding_batch_size=2).embed(["a", "b", "c", "d", "e"])

    assert [len(body["input"]) for body in sent.bodies] == [2, 2, 1]


def test_a_batched_answer_comes_back_in_the_original_order():
    # Each batch's vectors are numbered from zero inside that batch, so a
    # client that merely concatenated them would still look right. These
    # are distinguishable: the text is what it embeds to.
    sent = Recorder(
        replies=[
            payload([[1.0, 1.0, 1.0], [2.0, 2.0, 2.0]]),
            payload([[3.0, 3.0, 3.0], [4.0, 4.0, 4.0]]),
            payload([[5.0, 5.0, 5.0]]),
        ]
    )

    vectors = client_with(sent, embedding_batch_size=2).embed(["a", "b", "c", "d", "e"])

    assert [vector[0] for vector in vectors] == [1.0, 2.0, 3.0, 4.0, 5.0]


def test_one_failed_batch_fails_the_whole_call():
    # Rather than returning the batches that worked, which would be a
    # short list silently matched against the wrong sections.
    sent = Recorder(replies=[payload([[1.0, 1.0, 1.0]]), http_error(500, "boom")])
    client = client_with(sent, embedding_batch_size=1)

    with pytest.raises(EmbeddingError):
        client.embed(["a", "b"])


def test_one_failed_batch_fails_the_whole_upload_too():
    # The same, for the client that retries: the second batch fails every
    # attempt it is given, so the retries are spent rather than skipped,
    # and what the caller gets is still a failure rather than one vector.
    sent = Recorder(replies=[payload([[1.0, 1.0, 1.0]]), *http_errors(500, "boom", ATTEMPTS)])
    client = upload_client_with(sent, embedding_batch_size=1)

    with pytest.raises(EmbeddingError):
        client.embed(["a", "b"])


def test_batched_refuses_a_size_of_zero():
    with pytest.raises(ValueError):
        list(batched(["a"], 0))


# --- putting the answers back in order ---------------------------------


def test_answers_are_ordered_by_the_index_the_provider_reported():
    # The endpoint does not promise array order. This is the single most
    # consequential thing in the file: a vector attached to the wrong
    # section produces confident citations of the wrong paragraph, and
    # nothing anywhere would report an error.
    out_of_order = payload([[9.0, 9.0, 9.0], [1.0, 1.0, 1.0]], indices=[1, 0])
    sent = Recorder(replies=[out_of_order])

    vectors = client_with(sent).embed(["first", "second"])

    assert vectors == [[1.0, 1.0, 1.0], [9.0, 9.0, 9.0]]


def test_read_embeddings_refuses_a_duplicated_index():
    duplicated = {
        "data": [
            {"index": 0, "embedding": [1.0]},
            {"index": 0, "embedding": [2.0]},
        ]
    }
    with pytest.raises(EmbeddingError, match="twice"):
        read_embeddings(duplicated, expected=2)


def test_read_embeddings_refuses_an_index_nobody_asked_for():
    with pytest.raises(EmbeddingError, match="not asked for"):
        read_embeddings({"data": [{"index": 7, "embedding": [1.0]}]}, expected=1)


def test_read_embeddings_refuses_a_non_integer_index():
    with pytest.raises(EmbeddingError, match="integer 'index'"):
        read_embeddings({"data": [{"index": "0", "embedding": [1.0]}]}, expected=1)


# --- a reply that makes no sense ---------------------------------------


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ([], "not a JSON object"),
        ({}, "no 'data' array"),
        ({"data": "nope"}, "no 'data' array"),
        ({"data": [{"index": 0, "embedding": [1.0]}, {"index": 1, "embedding": [1.0]}]}, "got 2"),
        ({"data": ["nope"]}, "not an object"),
        ({"data": [{"index": 0}]}, "missing or empty"),
        ({"data": [{"index": 0, "embedding": []}]}, "missing or empty"),
        ({"data": [{"index": 0, "embedding": "nope"}]}, "missing or empty"),
        ({"data": [{"index": 0, "embedding": ["1.0"]}]}, "not a number"),
    ],
)
def test_read_embeddings_refuses_a_malformed_shape(body, expected):
    with pytest.raises(EmbeddingError, match=expected):
        read_embeddings(body, expected=1)


def test_a_vector_of_booleans_is_not_a_vector_of_numbers():
    # `isinstance(True, int)` is True in Python, so a naive number check
    # would accept this and store a vector of ones and zeros.
    with pytest.raises(EmbeddingError, match="not a number"):
        read_embeddings({"data": [{"index": 0, "embedding": [True, False]}]}, expected=1)


def test_a_reply_that_is_not_json_is_refused():
    sent = Recorder(replies=[b"<html>Bad Gateway</html>"])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="not JSON"):
        client.embed(["hello"])


# --- the width has to match --------------------------------------------


def test_a_different_vector_width_is_refused():
    sent = Recorder(replies=[payload([[1.0] * 768])])
    client = client_with(sent)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    message = str(refused.value)
    assert "768" in message
    assert "EMBEDDING_DIMENSIONS is 3" in message
    # The actionable half: the width follows from the model.
    assert "EMBEDDING_MODEL" in message


def test_the_configured_width_is_accepted():
    sent = Recorder(replies=[payload([[0.1, 0.2, 0.3]])])

    assert client_with(sent).embed(["hello"]) == [[0.1, 0.2, 0.3]]


# --- refusals, outages and timeouts ------------------------------------


def test_a_401_says_the_key_may_be_wrong():
    sent = Recorder(replies=[http_error(401, '{"error": "invalid_api_key"}')])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="may be wrong or revoked"):
        client.embed(["hello"])


def test_a_429_says_the_account_may_be_out_of_credit():
    # The real failure on this project's first live attempt: the key was
    # valid and the account was empty. A bare "429" sends somebody looking
    # at the wrong thing.
    sent = Recorder(replies=[http_error(429, '{"error": "insufficient_quota"}')])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="out of credit"):
        client.embed(["hello"])


def test_a_refusal_carries_the_providers_own_words():
    sent = Recorder(replies=[http_error(400, '{"error": "input is too long"}')])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="input is too long"):
        client.embed(["hello"])


def test_the_key_never_appears_in_an_error():
    # Providers echo the request back in error payloads.
    sent = Recorder(replies=[http_error(400, f'{{"error": "bad request with {KEY}"}}')])
    client = client_with(sent)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    assert KEY not in str(refused.value)
    assert "***" in str(refused.value)


def test_an_unreachable_provider_is_reported_as_unreachable():
    sent = Recorder(replies=[urllib.error.URLError("no route to host")])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="could not reach"):
        client.embed(["hello"])


def test_an_outage_that_outlasts_an_uploads_retries_is_still_named_as_one():
    sent = Recorder(replies=[urllib.error.URLError("no route to host")] * ATTEMPTS)
    client = upload_client_with(sent)

    with pytest.raises(EmbeddingError, match="could not reach"):
        client.embed(["hello"])


def test_a_timeout_names_the_limit_it_passed():
    sent = Recorder(replies=[TimeoutError()])
    client = client_with(sent)

    with pytest.raises(EmbeddingError, match="within 9.5 seconds"):
        client.embed(["hello"])


# --- a hiccup does not cost the upload (ON-74) -------------------------
#
# Before this, one 500 from the provider threw away a document that was
# fine and sent an HR administrator back to the Admin Upload Page to do
# the whole upload again. These are the tests for the split: which path
# retries at all, what is worth sending again, what is not, and the fact
# that a retried batch still produces a complete set of vectors rather
# than a short one.


def test_a_transient_failure_still_produces_a_complete_upload():
    # The whole point of the retry. Three sections, the middle batch
    # fails once, and the caller must still get three vectors in the
    # order it asked for them - a short or reordered list is what
    # attaches a vector to the wrong section.
    pauses = Pauses()
    sent = Recorder(
        replies=[
            payload([[1.0, 1.0, 1.0]]),
            http_error(503, "upstream hiccup"),
            payload([[2.0, 2.0, 2.0]]),
            payload([[3.0, 3.0, 3.0]]),
        ]
    )

    vectors = upload_client_with(sent, pauses, embedding_batch_size=1).embed(["a", "b", "c"])

    assert vectors == [[1.0, 1.0, 1.0], [2.0, 2.0, 2.0], [3.0, 3.0, 3.0]]
    assert len(sent.requests) == 4
    assert pauses.seconds == [RETRY_PAUSES_SECONDS[0]]


def test_a_failed_batch_is_retried_twice_before_the_upload_is_abandoned():
    pauses = Pauses()
    sent = Recorder(replies=http_errors(503, "still down", ATTEMPTS))
    client = upload_client_with(sent, pauses)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    assert len(sent.requests) == ATTEMPTS == 3
    assert pauses.seconds == list(RETRY_PAUSES_SECONDS)
    # Which it was: a provider that broke three times running is a
    # different thing to look at from a key that will never work.
    assert f"{ATTEMPTS} times" in str(refused.value)


def test_the_retried_batch_is_the_same_request():
    # A retry that sent different texts would embed the wrong sections.
    sent = Recorder(replies=[http_error(500, "boom"), payload([[1.0, 1.0, 1.0]])])

    upload_client_with(sent).embed(["the one section"])

    assert sent.bodies[0] == sent.bodies[1]
    assert sent.bodies[1]["input"] == ["the one section"]


def test_a_timeout_is_tried_again():
    sent = Recorder(replies=[TimeoutError(), payload([[1.0, 1.0, 1.0]])])

    assert upload_client_with(sent).embed(["hello"]) == [[1.0, 1.0, 1.0]]


def test_an_unreachable_provider_is_tried_again():
    sent = Recorder(replies=[urllib.error.URLError("connection reset"), payload([[1.0, 1.0, 1.0]])])

    assert upload_client_with(sent).embed(["hello"]) == [[1.0, 1.0, 1.0]]


def test_a_rate_limit_is_tried_again():
    # A 429 that is a rate limit clears in a moment, which is the one
    # thing a short pause is for.
    sent = Recorder(
        replies=[
            http_error(429, '{"error": {"code": "rate_limit_exceeded"}}'),
            payload([[1.0, 1.0, 1.0]]),
        ]
    )

    assert upload_client_with(sent).embed(["hello"]) == [[1.0, 1.0, 1.0]]


@pytest.mark.parametrize(
    ("code", "body"),
    [
        (401, '{"error": "invalid_api_key"}'),
        (403, '{"error": "forbidden"}'),
        (400, '{"error": "input is too long"}'),
        (404, '{"error": "no such model"}'),
        # The real one on this project: the key is valid and the account
        # is empty. Retrying spends two pauses to be told the same thing.
        (429, '{"error": {"code": "credit_balance_exhausted"}}'),
        (429, '{"error": {"code": "insufficient_quota"}}'),
        # OpenAI's actual body, where the code is in `type` as well and
        # the prose happens to be about quota.
        (
            429,
            '{"error": {"message": "You exceeded your current quota.", '
            '"type": "insufficient_quota", "param": null, "code": "insufficient_quota"}}',
        ),
    ],
)
def test_a_permanent_failure_is_not_retried(code, body):
    pauses = Pauses()
    sent = Recorder(replies=[http_error(code, body)])
    client = upload_client_with(sent, pauses)

    with pytest.raises(EmbeddingError):
        client.embed(["hello"])

    assert len(sent.requests) == 1
    assert pauses.seconds == []


@pytest.mark.parametrize(
    "body",
    [
        # The reason the markers are matched against the code fields and
        # not the whole body: every one of these is a failure that would
        # have cleared, and every one of them mentions billing or credit
        # somewhere a substring search would find it.
        '{"error": {"type": "rate_limit_exceeded", "message": "Too many requests while '
        'your billing plan is upgraded; please retry."}}',
        '{"error": {"type": "server_error", "message": "The billing service is '
        'temporarily unavailable."}}',
        '{"error": {"type": "overloaded_error", "message": "Your credit balance is fine; '
        'the model is busy."}}',
        "429 Too Many Requests - see https://provider.test/docs/billing",
    ],
)
def test_a_transient_failure_that_merely_mentions_billing_is_still_retried(body):
    pauses = Pauses()
    sent = Recorder(replies=[http_error(429, body), payload([[1.0, 1.0, 1.0]])])

    assert upload_client_with(sent, pauses).embed(["hello"]) == [[1.0, 1.0, 1.0]]
    assert len(sent.requests) == 2
    assert pauses.seconds == [RETRY_PAUSES_SECONDS[0]]


def test_an_empty_account_says_so_rather_than_blaming_the_rate_limit():
    # The two 429s need different answers: one is "wait", the other is
    # "add credit", and sending somebody to the wrong one of those costs
    # an afternoon.
    sent = Recorder(replies=[http_error(429, '{"error": {"code": "credit_balance_exhausted"}}')])
    client = upload_client_with(sent)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    message = str(refused.value)
    assert "out of credit" in message
    assert "will not help" in message


def test_a_rate_limit_that_never_clears_says_it_was_the_rate_limit():
    sent = Recorder(
        replies=http_errors(429, '{"error": {"code": "rate_limit_exceeded"}}', ATTEMPTS)
    )
    client = upload_client_with(sent)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    message = str(refused.value)
    assert "rate limit" in message
    assert "out of credit" not in message


def test_a_429_with_no_code_in_it_names_both_possibilities():
    # Nothing to go on, so neither may be asserted. Both are named,
    # because an empty account is the expensive one to miss.
    sent = Recorder(replies=http_errors(429, "slow down", ATTEMPTS))
    client = upload_client_with(sent)

    with pytest.raises(EmbeddingError) as refused:
        client.embed(["hello"])

    message = str(refused.value)
    assert "rate limit" in message
    assert "out of credit" in message
    assert "no code was given" in message


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ('{"error": {"code": "insufficient_quota"}}', {"insufficient_quota"}),
        ('{"error": {"type": "rate_limit_exceeded"}}', {"rate_limit_exceeded"}),
        ('{"error": "insufficient_quota"}', {"insufficient_quota"}),
        ('{"type": "error", "error": {"type": "overloaded_error"}}', {"error", "overloaded_error"}),
        ('{"code": "INSUFFICIENT_QUOTA"}', {"insufficient_quota"}),
        # Nowhere a code lives, so nothing is read out of it.
        ('{"error": {"message": "please check your billing settings"}}', set()),
        ("not json at all", set()),
        ("[1, 2, 3]", set()),
        ('{"error": {"code": 429}}', set()),
    ],
)
def test_error_codes_reads_only_the_fields_that_carry_a_code(body, expected):
    assert error_codes(body) == expected


def test_an_answer_that_makes_no_sense_is_not_retried():
    # The request arrived and the provider answered; the answer being
    # wrong is a provider behaving badly, not a hiccup, and sending the
    # same batch again would only pay for the same bad answer twice.
    pauses = Pauses()
    sent = Recorder(replies=[payload([[1.0] * 768])])
    client = upload_client_with(sent, pauses)

    with pytest.raises(EmbeddingError, match="768"):
        client.embed(["hello"])

    assert len(sent.requests) == 1
    assert pauses.seconds == []


def test_the_retry_does_not_sleep_by_accident_in_the_real_client():
    # The default sleep is the real one, so a test that forgot to inject
    # `Pauses` would be slow rather than silently sleeping nothing - and
    # the application gets a real pause, which is the point of it.
    import time

    assert HostedEmbeddingClient(settings_for())._sleep is time.sleep


# --- and the question path does not retry (ON-74, review finding 1) ----
#
# `embed` is shared: the same client embeds an uploaded document's
# sections (U4) and an employee's question (step 2 of the ask flow). The
# LLM Gateway gives the ask flow 20 seconds in total, so a retry on that
# side spends the backoff making an employee wait longer for the same HR
# fallback. The first round of ON-74 put the retry in the shared method
# and nothing here caught it, which is why these are the tests that
# matter most in this file.


def test_a_failing_question_is_attempted_exactly_once():
    """The test whose absence let the retry onto the ask flow.

    Through `embed_question` itself rather than through `embed`, because
    what has to hold is the behaviour of the call the Retrieval Service
    makes - not the behaviour of a client a test chose to build.
    """
    pauses = Pauses()
    sent = Recorder(replies=http_errors(503, "upstream hiccup", ATTEMPTS))

    with pytest.raises(EmbeddingError, match="503"):
        embed_question("how much parental leave do I get?", provider=client_with(sent, pauses))

    assert len(sent.requests) == 1
    assert pauses.seconds == []


@pytest.mark.parametrize(
    "make_failure",
    [
        lambda: http_error(503, "upstream hiccup"),
        lambda: http_error(429, '{"error": {"code": "rate_limit_exceeded"}}'),
        lambda: urllib.error.URLError("connection reset"),
        lambda: TimeoutError(),
    ],
    ids=["a 503", "a rate limit", "unreachable", "a timeout"],
)
def test_no_kind_of_transient_failure_is_retried_outside_an_upload(make_failure):
    # A factory rather than the exception itself: parametrize values are
    # built once at collection, and an HTTPError's body is read once.
    pauses = Pauses()
    sent = Recorder(replies=[make_failure(), payload([[1.0, 1.0, 1.0]])])
    client = client_with(sent, pauses)

    with pytest.raises(EmbeddingError):
        client.embed(["hello"])

    assert len(sent.requests) == 1
    assert pauses.seconds == []


def test_a_single_attempt_reports_the_failure_without_an_attempt_count():
    # What it said before ON-74, unchanged: "tried 3 times" on the ask
    # flow would be a claim about something that did not happen.
    sent = Recorder(replies=[TimeoutError()])

    with pytest.raises(EmbeddingError) as refused:
        client_with(sent).embed(["hello"])

    assert "times" not in str(refused.value)
    assert "upload" not in str(refused.value)


def test_the_provider_an_upload_asks_for_is_the_retrying_one():
    pauses = Pauses()
    sent = Recorder(replies=[http_error(503, "hiccup"), payload([[1.0, 1.0, 1.0]])])

    provider = retrying_for_upload(client_with(sent, pauses))

    assert provider.embed(["hello"]) == [[1.0, 1.0, 1.0]]
    assert len(sent.requests) == 2


def test_asking_for_the_upload_provider_does_not_change_the_one_it_was_given():
    # A copy, not a flag flipped in place: one upload must not make a
    # client that somebody else is holding start retrying.
    sent = Recorder(replies=[http_error(503, "hiccup"), payload([[1.0, 1.0, 1.0]])])
    question_client = client_with(sent)

    question_client.for_upload()

    with pytest.raises(EmbeddingError, match="503"):
        question_client.embed(["hello"])
    assert len(sent.requests) == 1


def test_a_provider_that_is_not_this_client_is_handed_back_untouched():
    # The Mock embeds in process and has nothing to have a hiccup over,
    # so there is nothing to wrap and wrapping it would hide which
    # provider an upload actually used.
    mock = MockEmbedder(settings_for(embedding_provider="mock", embedding_dimensions=8))

    assert retrying_for_upload(mock) is mock


def test_an_upload_embeds_through_a_client_that_retries():
    """The wiring, from the module the Documents API imports.

    `get_provider` builds the plain client - one attempt - and
    `retrying_for_upload` is the single place that turns the retry on, so
    this is the pair of facts the endpoint depends on.
    """
    settings = settings_for()

    chosen = get_provider(settings)

    assert isinstance(chosen, HostedEmbeddingClient)
    assert chosen._retry_transient is False
    assert retrying_for_upload(chosen)._retry_transient is True


# --- redaction ---------------------------------------------------------


def test_redact_removes_the_secret():
    assert redact(f"sent {KEY} along", KEY) == "sent *** along"


def test_redact_leaves_text_alone_when_there_is_no_secret():
    assert redact("nothing to hide", "") == "nothing to hide"
