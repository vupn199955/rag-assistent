import io
import unittest
from urllib.error import HTTPError
from unittest.mock import patch

from scripts.smoke_ingestion import upload_pdf


class AuthorizedSmokeUploadTests(unittest.TestCase):
    @patch("scripts.smoke_ingestion.urlopen")
    def test_fetches_token_and_uploads_to_the_configured_api(self, open_url):
        api = "https://portal.example/api"
        receipt = io.BytesIO(b'{"id":"document-id"}')
        receipt.status = 201
        open_url.side_effect = [io.BytesIO(b'{"csrfToken":"test-token"}'), receipt]

        self.assertEqual(upload_pdf(api, "test-session", "example.pdf"), {"id": "document-id"})
        session, upload = [call.args[0] for call in open_url.call_args_list]
        self.assertEqual(session.full_url, api + "/admin/session")
        self.assertEqual(upload.full_url, api + "/upload")
        for request in [session, upload]:
            self.assertEqual(request.get_header("Cookie"), "rag_admin_session=test-session")
            self.assertNotIn("Cookie", request.headers)  # Do not forward cookies on redirects.
        self.assertEqual(upload.get_header("X-csrf-token"), "test-token")
        self.assertIn(b'name="file"; filename="example.pdf"', upload.data)
        self.assertIn(b"%PDF-", upload.data)

    @patch("scripts.smoke_ingestion.urlopen")
    def test_stops_before_upload_for_an_expired_cookie(self, open_url):
        open_url.side_effect = HTTPError("https://portal.example", 401, "Unauthorized", {}, None)
        with self.assertRaises(HTTPError):
            upload_pdf("https://portal.example", "expired", "example.pdf")
        open_url.assert_called_once()
