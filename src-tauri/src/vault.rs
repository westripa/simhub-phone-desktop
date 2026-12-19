use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const VAULT_FILE_NAME: &str = "sip-credentials.vault.v1.json";
const KEY_FILE_NAME: &str = "sip-credentials.key";
const VAULT_VERSION: u32 = 1;
#[cfg(target_os = "windows")]
const SCHEME_DPAPI: &str = "dpapi-v1";
const SCHEME_LOCAL_AE: &str = "sha256-ctr-hmac-v1";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredIceServer {
    pub urls: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredCredential {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ha1: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ice_servers: Option<Vec<StoredIceServer>>,
}

impl StoredCredential {
    fn is_empty(&self) -> bool {
        let has_ha1 = self.ha1.as_deref().is_some_and(|v| !v.trim().is_empty());
        let has_pass = self.password.as_deref().is_some_and(|v| !v.is_empty());
        let has_ice = self.ice_servers.as_ref().is_some_and(|v| !v.is_empty());
        !has_ha1 && !has_pass && !has_ice
    }
}

pub type CredentialMap = BTreeMap<String, StoredCredential>;

#[derive(Debug, Serialize, Deserialize)]
struct VaultEnvelope {
    version: u32,
    scheme: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    ciphertext: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
}

#[tauri::command]
pub fn load_sip_credentials(app: AppHandle) -> Result<CredentialMap, String> {
    let dir = resolve_vault_dir(&app)?;
    Ok(load_from_dir(&dir))
}

#[tauri::command]
pub fn save_sip_credentials(app: AppHandle, credentials: CredentialMap) -> Result<(), String> {
    let dir = resolve_vault_dir(&app)?;
    save_to_dir(&dir, &credentials)
}

#[tauri::command]
pub fn clear_sip_credentials(app: AppHandle) -> Result<(), String> {
    let dir = resolve_vault_dir(&app)?;
    clear_in_dir(&dir)
}

fn resolve_vault_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|err| format!("failed to resolve local data dir: {err}"))
}

pub fn load_from_dir(dir: &Path) -> CredentialMap {
    let path = dir.join(VAULT_FILE_NAME);
    let raw = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return CredentialMap::new(),
        Err(_) => return CredentialMap::new(),
    };
    let envelope: VaultEnvelope = match serde_json::from_slice(&raw) {
        Ok(env) => env,
        Err(_) => return CredentialMap::new(),
    };
    if envelope.version != VAULT_VERSION {
        return CredentialMap::new();
    }
    let mut plaintext = match open_envelope(dir, &envelope) {
        Ok(bytes) => bytes,
        Err(_) => return CredentialMap::new(),
    };
    let parsed = serde_json::from_slice::<CredentialMap>(&plaintext).unwrap_or_default();
    wipe_bytes(&mut plaintext);
    sanitize_map(&parsed)
}

pub fn save_to_dir(dir: &Path, credentials: &CredentialMap) -> Result<(), String> {
    let cleaned = sanitize_map(credentials);
    if cleaned.is_empty() {
        return clear_in_dir(dir);
    }
    ensure_secure_dir(dir)?;
    let mut plaintext =
        serde_json::to_vec(&cleaned).map_err(|err| format!("serialize credentials failed: {err}"))?;
    let envelope_res = seal_envelope(dir, &plaintext);
    wipe_bytes(&mut plaintext);
    let envelope = envelope_res?;
    let encoded =
        serde_json::to_vec(&envelope).map_err(|err| format!("serialize vault envelope failed: {err}"))?;
    write_file_atomic(dir, &dir.join(VAULT_FILE_NAME), &encoded)
}

pub fn clear_in_dir(dir: &Path) -> Result<(), String> {
    let path = dir.join(VAULT_FILE_NAME);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove vault failed: {err}")),
    }
}

fn sanitize_map(input: &CredentialMap) -> CredentialMap {
    let mut out = CredentialMap::new();
    for (key, cred) in input {
        let trimmed = key.trim();
        if trimmed.is_empty() || cred.is_empty() {
            continue;
        }
        out.insert(
            trimmed.to_string(),
            StoredCredential {
                ha1: cred
                    .ha1
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(|v| v.to_ascii_lowercase()),
                password: cred
                    .password
                    .as_deref()
                    .filter(|v| !v.is_empty())
                    .map(ToString::to_string),
                ice_servers: cred
                    .ice_servers
                    .as_ref()
                    .filter(|list| !list.is_empty())
                    .cloned(),
            },
        );
    }
    out
}

fn ensure_secure_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|err| format!("create vault dir failed: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_file_atomic(dir: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut suffix = [0u8; 8];
    fill_random(&mut suffix)?;
    let tmp = dir.join(format!(".sip-vault-{}.tmp", hex_encode(&suffix)));
    let write_res = (|| -> Result<(), String> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp)
            .map_err(|err| format!("create temp vault failed: {err}"))?;
        file.write_all(bytes)
            .map_err(|err| format!("write temp vault failed: {err}"))?;
        file.sync_all()
            .map_err(|err| format!("sync temp vault failed: {err}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("replace vault failed: {err}"));
    }
    Ok(())
}

fn seal_envelope(dir: &Path, plaintext: &[u8]) -> Result<VaultEnvelope, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = dir;
        let protected = dpapi::protect(plaintext)?;
        Ok(VaultEnvelope {
            version: VAULT_VERSION,
            scheme: SCHEME_DPAPI.to_string(),
            nonce: None,
            ciphertext: hex_encode(&protected),
            tag: None,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut key = load_or_create_local_key(dir)?;
        let res = seal_with_key(&key, plaintext);
        wipe_bytes(&mut key);
        res
    }
}

fn open_envelope(dir: &Path, envelope: &VaultEnvelope) -> Result<Vec<u8>, String> {
    match envelope.scheme.as_str() {
        #[cfg(target_os = "windows")]
        SCHEME_DPAPI => {
            let raw = hex_decode(&envelope.ciphertext)?;
            dpapi::unprotect(&raw)
        }
        SCHEME_LOCAL_AE => {
            let mut key = load_existing_local_key(dir)?;
            let res = open_with_key(&key, envelope);
            wipe_bytes(&mut key);
            res
        }
        _ => Err("unsupported vault scheme".to_string()),
    }
}

#[cfg(not(target_os = "windows"))]
fn load_or_create_local_key(dir: &Path) -> Result<[u8; 32], String> {
    if let Ok(key) = load_existing_local_key(dir) {
        return Ok(key);
    }
    ensure_secure_dir(dir)?;
    let mut key = [0u8; 32];
    fill_random(&mut key)?;
    let key_path = dir.join(KEY_FILE_NAME);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(&key_path) {
        Ok(mut file) => {
            let hex_key = hex_encode(&key);
            file.write_all(hex_key.as_bytes())
                .map_err(|err| format!("write vault key failed: {err}"))?;
            file.sync_all()
                .map_err(|err| format!("sync vault key failed: {err}"))?;
            Ok(key)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            wipe_bytes(&mut key);
            load_existing_local_key(dir)
        }
        Err(err) => {
            wipe_bytes(&mut key);
            Err(format!("create vault key failed: {err}"))
        }
    }
}

fn load_existing_local_key(dir: &Path) -> Result<[u8; 32], String> {
    let raw = fs::read_to_string(dir.join(KEY_FILE_NAME))
        .map_err(|err| format!("read vault key failed: {err}"))?;
    let bytes = hex_decode(raw.trim())?;
    if bytes.len() != 32 {
        return Err("invalid vault key length".to_string());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn derive_subkey(domain: &[u8], master_key: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update(master_key);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn hmac_sha256(key: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..32 {
        ipad[i] ^= key[i];
        opad[i] ^= key[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    for part in parts {
        inner.update(part);
    }
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let digest = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn sha256_ctr_xor(enc_key: &[u8; 32], nonce: &[u8; 16], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    for (idx, chunk) in data.chunks(32).enumerate() {
        let counter = (idx as u32).to_be_bytes();
        let mut hasher = Sha256::new();
        hasher.update(enc_key);
        hasher.update(nonce);
        hasher.update(counter);
        let mask = hasher.finalize();
        for (b, m) in chunk.iter().zip(mask.iter()) {
            out.push(b ^ m);
        }
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(any(not(target_os = "windows"), test))]
fn seal_with_key(master_key: &[u8; 32], plaintext: &[u8]) -> Result<VaultEnvelope, String> {
    let mut nonce = [0u8; 16];
    fill_random(&mut nonce)?;
    let mut enc_key = derive_subkey(b"simhub-sip-vault-enc-v1", master_key);
    let mut mac_key = derive_subkey(b"simhub-sip-vault-mac-v1", master_key);
    let ciphertext = sha256_ctr_xor(&enc_key, &nonce, plaintext);
    let tag = hmac_sha256(&mac_key, &[b"simhub-sip-vault-v1", &nonce, &ciphertext]);
    wipe_bytes(&mut enc_key);
    wipe_bytes(&mut mac_key);
    Ok(VaultEnvelope {
        version: VAULT_VERSION,
        scheme: SCHEME_LOCAL_AE.to_string(),
        nonce: Some(hex_encode(&nonce)),
        ciphertext: hex_encode(&ciphertext),
        tag: Some(hex_encode(&tag)),
    })
}

fn open_with_key(master_key: &[u8; 32], envelope: &VaultEnvelope) -> Result<Vec<u8>, String> {
    let nonce_hex = envelope
        .nonce
        .as_deref()
        .ok_or_else(|| "missing vault nonce".to_string())?;
    let tag_hex = envelope
        .tag
        .as_deref()
        .ok_or_else(|| "missing vault tag".to_string())?;
    let nonce_bytes = hex_decode(nonce_hex)?;
    if nonce_bytes.len() != 16 {
        return Err("invalid vault nonce length".to_string());
    }
    let mut nonce = [0u8; 16];
    nonce.copy_from_slice(&nonce_bytes);
    let expected_tag = hex_decode(tag_hex)?;
    let ciphertext = hex_decode(&envelope.ciphertext)?;

    let mut enc_key = derive_subkey(b"simhub-sip-vault-enc-v1", master_key);
    let mut mac_key = derive_subkey(b"simhub-sip-vault-mac-v1", master_key);
    let actual_tag = hmac_sha256(&mac_key, &[b"simhub-sip-vault-v1", &nonce, &ciphertext]);
    wipe_bytes(&mut mac_key);
    if !constant_time_eq(&actual_tag, &expected_tag) {
        wipe_bytes(&mut enc_key);
        return Err("vault authentication failed".to_string());
    }
    let plaintext = sha256_ctr_xor(&enc_key, &nonce, &ciphertext);
    wipe_bytes(&mut enc_key);
    Ok(plaintext)
}

fn fill_random(dest: &mut [u8]) -> Result<(), String> {
    getrandom::fill(dest).map_err(|err| format!("rng failure: {err}"))
}

fn wipe_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        *b = 0;
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(TABLE[(b >> 4) as usize] as char);
        out.push(TABLE[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(input: &str) -> Result<Vec<u8>, String> {
    let raw = input.as_bytes();
    if raw.len() % 2 != 0 {
        return Err("odd hex length".to_string());
    }
    let mut out = Vec::with_capacity(raw.len() / 2);
    for pair in raw.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, String> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err("invalid hex character".to_string()),
    }
}

#[cfg(target_os = "windows")]
mod dpapi {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;
    const ENTROPY: &[u8] = b"simhub-phone-sip-vault-v1";

    #[link(name = "Crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "Kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    pub fn protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = plaintext.to_vec();
        let mut entropy = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len())
                .map_err(|_| "vault payload too large".to_string())?,
            pb_data: input.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy.len() as u32,
            pb_data: entropy.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("DPAPI CryptProtectData failed".to_string());
        }
        let result = unsafe {
            std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize).to_vec()
        };
        unsafe { LocalFree(out_blob.pb_data as *mut c_void) };
        Ok(result)
    }

    pub fn unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = ciphertext.to_vec();
        let mut entropy = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len())
                .map_err(|_| "vault payload too large".to_string())?,
            pb_data: input.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy.len() as u32,
            pb_data: entropy.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("DPAPI CryptUnprotectData failed".to_string());
        }
        let result = unsafe {
            std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize).to_vec()
        };
        unsafe { LocalFree(out_blob.pb_data as *mut c_void) };
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let mut suffix = [0u8; 6];
        fill_random(&mut suffix).expect("rng");
        let dir = std::env::temp_dir().join(format!(
            "simhub-vault-test-{tag}-{}",
            hex_encode(&suffix)
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn seal_and_open_roundtrip_and_tamper_detection() {
        let key = [0x42u8; 32];
        let payload = br#"{"alice@pbx.local":{"ha1":"8a4f2c9012e34b567890abcdef123456"}}"#;
        let mut env = seal_with_key(&key, payload).expect("seal");
        assert_ne!(env.ciphertext, hex_encode(payload));

        let opened = open_with_key(&key, &env).expect("open");
        assert_eq!(opened, payload);

        // Flip 1 character in ciphertext -> MAC verification must reject.
        let mut tampered = env.ciphertext.clone().into_bytes();
        tampered[0] = if tampered[0] == b'0' { b'1' } else { b'0' };
        env.ciphertext = String::from_utf8(tampered).expect("utf8");
        assert!(open_with_key(&key, &env).is_err());
    }

    #[test]
    fn vault_file_roundtrip_does_not_leak_plaintext_and_handles_corruption() {
        let dir = temp_test_dir("roundtrip");
        let mut creds = CredentialMap::new();
        creds.insert(
            "c_desk01@sip.example.invalid".to_string(),
            StoredCredential {
                ha1: Some("8A4F2C9012E34B567890ABCDEF123456".to_string()),
                password: None,
                ice_servers: Some(vec![StoredIceServer {
                    urls: serde_json::json!("turns:turn.example.invalid:5349"),
                    username: Some("turn-user".to_string()),
                    credential: Some("turn-secret-fixture".to_string()),
                }]),
            },
        );
        creds.insert(
            "empty@sip.example.invalid".to_string(),
            StoredCredential::default(),
        );

        save_to_dir(&dir, &creds).expect("save");
        let raw_on_disk = fs::read_to_string(dir.join(VAULT_FILE_NAME)).expect("read file");
        assert!(!raw_on_disk.contains("8a4f2c9012e34b567890abcdef123456"));
        assert!(!raw_on_disk.contains("turn-secret-fixture"));

        let loaded = load_from_dir(&dir);
        assert_eq!(loaded.len(), 1);
        let item = loaded
            .get("c_desk01@sip.example.invalid")
            .expect("present");
        assert_eq!(
            item.ha1.as_deref(),
            Some("8a4f2c9012e34b567890abcdef123456")
        );
        assert_eq!(
            item.ice_servers.as_ref().and_then(|v| v[0].credential.as_deref()),
            Some("turn-secret-fixture")
        );

        // Corrupted vault returns empty map gracefully instead of panicking.
        fs::write(dir.join(VAULT_FILE_NAME), b"{corrupt").expect("corrupt write");
        assert!(load_from_dir(&dir).is_empty());

        // Saving empty map removes the vault file cleanly.
        save_to_dir(&dir, &creds).expect("resave");
        assert!(dir.join(VAULT_FILE_NAME).exists());
        save_to_dir(&dir, &CredentialMap::new()).expect("clear via empty save");
        assert!(!dir.join(VAULT_FILE_NAME).exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
