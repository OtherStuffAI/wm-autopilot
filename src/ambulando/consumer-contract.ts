import type { JsonRecord } from "../app-data/client";
import type { VerifiedMessageSource } from "./message-source";

export interface AmbulandoDispatch {
  /** Existing durable dispatcher must reconcile intent keys after unknown submission, never blindly replay. */
  submit(
    intentKey: string,
    source: VerifiedMessageSource,
  ): Promise<{ sessionId: string }>;
  reconcile(
    intentKey: string,
  ): Promise<{ state: "accepted" | "completed"; sessionId: string } | null>;
}
export interface ConsumerAuthority {
  /** Current generic authority directory, fetched as the bound signer. */
  directory(): Promise<JsonRecord[]>;
  /** Must validate actual enrollment, runtime producer binding and local enabled profile. */
  target(): Promise<void>;
  authorizeAuthor?(authorNpub: string): Promise<void>;
  authorizeSource?(source: VerifiedMessageSource): Promise<void>;
}
