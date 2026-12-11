/**
 * Formato ammesso per i kid del keyring (APP_ENCRYPTION_KEYS e valori cifrati).
 * Esclude ':' e '|', separatori del formato `v1:<kid>:...` e dell'AAD.
 */
export const KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
