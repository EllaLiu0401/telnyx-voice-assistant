import Telnyx from "telnyx";

const apiKey = process.env.TELNYX_API_KEY;

if (!apiKey) {
  throw new Error(
    "TELNYX_API_KEY is not set. Export it in your environment before running this script; never store it in the repo.",
  );
}

/** The one Telnyx API client used by every script. */
export const telnyx = new Telnyx({ apiKey });
