/**
 * Kilo's session ids: `ses_` and 26 letters or digits (its identifier module, prefix `ses`, length 26). Here, apart
 * from kilo-provider.ts, so that utils/resume-session.ts reads it without importing the provider, which imports
 * services/traces-runtime.ts, which imports resume-session.ts back.
 */
export const KILO_SESSION_ID = /^ses_[0-9A-Za-z]{26}$/;
