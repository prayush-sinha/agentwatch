import http from "k6/http";
import crypto from "k6/crypto";
import exec from "k6/execution";
import { check } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";
const WEBHOOK_SECRET = __ENV.GITHUB_WEBHOOK_SECRET || "dev-webhook-secret-16chars";

export const options = {
  scenarios: {
    webhook_burst: {
      executor: "constant-arrival-rate",
      rate: 100,
      timeUnit: "1s",
      duration: "30s",
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<50"],
  },
};

export default function () {
  const iter = exec.scenario.iterationInTest;
  // 10% intentional duplicate delivery IDs to verify Redis SET NX deduplication under load.
  const isDuplicate = iter % 10 === 9;
  const deliveryId = isDuplicate
    ? `load-delivery-${Math.max(0, iter - 1)}`
    : `load-delivery-${iter}`;

  const body = JSON.stringify({
    action: "opened",
    number: (iter % 1000) + 1,
    pull_request: {
      number: (iter % 1000) + 1,
      head: { sha: "0123456789abcdef0123456789abcdef01234567" },
    },
    repository: {
      name: "agentwatch",
      full_name: "acme/agentwatch",
      owner: { login: "acme" },
    },
  });

  const signature = `sha256=${crypto.hmac("sha256", WEBHOOK_SECRET, body, "hex")}`;

  const res = http.post(`${BASE_URL}/webhooks/github`, body, {
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": deliveryId,
      "X-Hub-Signature-256": signature,
    },
  });

  check(res, {
    "accepted or deduplicated": (r) =>
      isDuplicate ? r.status === 200 : r.status === 202,
  });
}
