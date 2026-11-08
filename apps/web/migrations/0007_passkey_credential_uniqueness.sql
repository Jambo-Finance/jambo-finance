DROP INDEX "passkey_credentialID_idx";--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_credential_id_unique" UNIQUE("credential_id");