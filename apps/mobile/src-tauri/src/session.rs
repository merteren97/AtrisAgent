use keyring_core::{Entry, Error};
#[cfg(any(target_os = "android", target_os = "ios"))]
use keyring_core::api::CredentialStoreApi;

#[cfg(any(target_os = "android", target_os = "ios"))]
const SERVICE_NAME: &str = "com.atrishub.agent.mobile";
const TOKEN_ENTRY_KEY: &str = "hub-session-v1";
const PAIRING_ENTRY_KEY: &str = "desktop-pairing-v1";
const MAX_SECRET_BYTES: usize = 8192;

fn is_allowed_entry_key(key: &str) -> bool {
    matches!(key, TOKEN_ENTRY_KEY | PAIRING_ENTRY_KEY)
}

fn entry_for(key: &str) -> Result<Entry, String> {
    if !is_allowed_entry_key(key) {
        return Err("Unsupported secure storage key".into());
    }
    #[cfg(target_os = "android")]
    let store = android_native_keyring_store::Store::new().map_err(|_| "Secure storage unavailable")?;
    #[cfg(target_os = "ios")]
    let store = apple_native_keyring_store::protected::Store::new().map_err(|_| "Secure storage unavailable")?;
    #[cfg(any(target_os = "android", target_os = "ios"))]
    return store
        .build(SERVICE_NAME, key, None)
        .map_err(|_| "Secure storage unavailable".into());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    Err("Secure sessions are available on iOS and Android".into())
}

fn validate_token(token: &str) -> Result<(), String> {
    if token.is_empty() || token.len() > MAX_SECRET_BYTES || token.chars().any(|c| c.is_control()) {
        return Err("Invalid session token".into());
    }
    Ok(())
}

fn validate_pairing(pairing: &str) -> Result<(), String> {
    if pairing.trim().is_empty()
        || pairing.len() > MAX_SECRET_BYTES
        || pairing
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("Invalid pairing record".into());
    }
    Ok(())
}

fn load_entry(key: &str, invalid_msg: &str, read_err_msg: &str) -> Result<Option<String>, String> {
    match entry_for(key)?.get_secret() {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| invalid_msg.into()),
        Err(Error::NoEntry) => Ok(None),
        Err(_) => Err(read_err_msg.into()),
    }
}

fn save_entry(key: &str, value: &str, write_err_msg: &str) -> Result<(), String> {
    entry_for(key)?
        .set_secret(value.as_bytes())
        .map_err(|_| write_err_msg.into())
}

fn delete_entry(key: &str, delete_err_msg: &str) -> Result<(), String> {
    match entry_for(key)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(_) => Err(delete_err_msg.into()),
    }
}

#[tauri::command]
pub fn load_mobile_token() -> Result<Option<String>, String> {
    load_entry(
        TOKEN_ENTRY_KEY,
        "Stored session is invalid",
        "Could not read secure session",
    )
}

#[tauri::command]
pub fn save_mobile_token(token: String) -> Result<(), String> {
    validate_token(&token)?;
    save_entry(TOKEN_ENTRY_KEY, &token, "Could not save secure session")
}

#[tauri::command]
pub fn delete_mobile_token() -> Result<(), String> {
    delete_entry(TOKEN_ENTRY_KEY, "Could not delete secure session")
}

#[tauri::command]
pub fn load_mobile_pairing() -> Result<Option<String>, String> {
    load_entry(
        PAIRING_ENTRY_KEY,
        "Stored pairing is invalid",
        "Could not read mobile pairing",
    )
}

#[tauri::command]
pub fn save_mobile_pairing(pairing: String) -> Result<(), String> {
    validate_pairing(&pairing)?;
    save_entry(PAIRING_ENTRY_KEY, &pairing, "Could not save mobile pairing")
}

#[tauri::command]
pub fn delete_mobile_pairing() -> Result<(), String> {
    delete_entry(PAIRING_ENTRY_KEY, "Could not delete mobile pairing")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlisted_keys_are_distinct_and_restricted() {
        assert_ne!(TOKEN_ENTRY_KEY, PAIRING_ENTRY_KEY);
        assert!(is_allowed_entry_key(TOKEN_ENTRY_KEY));
        assert!(is_allowed_entry_key(PAIRING_ENTRY_KEY));
        assert!(!is_allowed_entry_key(""));
        assert!(!is_allowed_entry_key("arbitrary-key"));
        assert_eq!(
            entry_for("arbitrary-key").err().as_deref(),
            Some("Unsupported secure storage key")
        );
    }

    #[test]
    fn token_validation_rejects_empty_oversized_and_control_chars() {
        assert!(validate_token("").is_err());
        assert!(validate_token(&"a".repeat(MAX_SECRET_BYTES + 1)).is_err());
        assert!(validate_token("abc\ndef").is_err());
        assert!(validate_token(&"a".repeat(MAX_SECRET_BYTES)).is_ok());
    }

    #[test]
    fn pairing_validation_rejects_empty_oversized_and_control_chars() {
        assert!(validate_pairing("").is_err());
        assert!(validate_pairing("   \n\t ").is_err());
        assert!(validate_pairing(&"x".repeat(MAX_SECRET_BYTES + 1)).is_err());
        assert!(validate_pairing("{\"code\":\"123456\"\0}").is_err());

        let valid = r#"{"code":"123456","deviceId":"dev-1"}"#;
        assert!(validate_pairing(valid).is_ok());
        assert!(validate_pairing(&"p".repeat(MAX_SECRET_BYTES)).is_ok());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn save_mobile_pairing_validates_before_platform_store() {
        assert_eq!(
            save_mobile_pairing(String::new()).err().as_deref(),
            Some("Invalid pairing record")
        );
        assert_eq!(
            save_mobile_pairing("p".repeat(MAX_SECRET_BYTES + 1))
                .err()
                .as_deref(),
            Some("Invalid pairing record")
        );
    }
}
