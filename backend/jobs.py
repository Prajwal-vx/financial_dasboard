"""Durable Redis jobs for user-facing email delivery."""

import logging
import os

from backend.shared_cache import cache_client

logger = logging.getLogger(__name__)


def enqueue_contact_email(payload) -> bool:
    if not os.getenv("REDIS_URL"):
        return False
    try:
        from rq import Queue, Retry

        Queue("mail", connection=cache_client()).enqueue(
            "backend.jobs.deliver_contact_email",
            payload.model_dump(mode="json"),
            job_timeout=30,
            result_ttl=3600,
            failure_ttl=86400,
            retry=Retry(max=3, interval=[10, 60, 300]),
        )
        return True
    except Exception:
        logger.exception("Could not enqueue contact email")
        return False


def deliver_contact_email(payload):
    from backend.main import _send_contact_email
    from backend.schemas import ContactInput

    _send_contact_email(ContactInput.model_validate(payload))
