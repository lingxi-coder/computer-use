//! Bounded, private Main-to-Host startup prefix for the frozen TextEdit
//! first-save flow. This data is never part of a desktop IPC Envelope.

use std::fmt;
use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

use interaction_contracts::desktop::owned_first_save::OwnedFirstSaveBootstrap as ContractBootstrap;
use zeroize::Zeroizing;

const INVALID: &str = "invalid private first-save bootstrap";
const MAX_BOOTSTRAP_BYTES: usize = 16 * 1024;

pub struct OwnedFirstSaveBootstrap(ContractBootstrap);

impl fmt::Debug for OwnedFirstSaveBootstrap {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedFirstSaveBootstrap([redacted])")
    }
}

impl OwnedFirstSaveBootstrap {
    /// Read one 4-byte big-endian length-prefixed bootstrap from the private
    /// supervisor pipe. Freshness is measured only after the complete bounded
    /// payload arrives.
    pub fn read(reader: &mut impl Read) -> Result<Self, String> {
        let bootstrap = Self::decode(reader)?;
        let now_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| INVALID.to_string())?
            .as_millis()
            .try_into()
            .map_err(|_| INVALID.to_string())?;
        bootstrap
            .registration
            .validate_at(now_unix_ms)
            .and_then(|()| bootstrap.validate())
            .map_err(|_| INVALID.to_string())?;
        Ok(Self(bootstrap))
    }

    #[cfg(test)]
    fn read_at(reader: &mut impl Read, now_unix_ms: u64) -> Result<Self, String> {
        let bootstrap = Self::decode(reader)?;
        bootstrap
            .registration
            .validate_at(now_unix_ms)
            .and_then(|()| bootstrap.validate())
            .map_err(|_| INVALID.to_string())?;
        Ok(Self(bootstrap))
    }

    fn decode(reader: &mut impl Read) -> Result<ContractBootstrap, String> {
        let mut length = [0; 4];
        reader
            .read_exact(&mut length)
            .map_err(|_| INVALID.to_string())?;
        let length = u32::from_be_bytes(length) as usize;
        if length == 0 || length > MAX_BOOTSTRAP_BYTES {
            return Err(INVALID.into());
        }
        let mut bytes = Zeroizing::new(vec![0; length]);
        reader
            .read_exact(&mut bytes)
            .map_err(|_| INVALID.to_string())?;
        serde_json::from_slice(&bytes).map_err(|_| INVALID.to_string())
    }

    pub fn into_bootstrap(self) -> Box<ContractBootstrap> {
        Box::new(self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const NOW: u64 = 1_800_000_000_000;
    const CONTENT: &str = "Lingxi TextEdit verification TEXTEDIT-01.\n";

    fn payload() -> Value {
        json!({
            "registration": {
                "kind": "untitled_textedit_v1", "version": 1,
                "registration_id": "123e4567-e89b-42d3-a456-426614174000",
                "task_id": "TEXTEDIT-01", "pid": 1234,
                "start_seconds": 1700000000, "start_micros": 123456,
                "executable_path": "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
                "bundle_id": "com.apple.TextEdit", "output_directory": "/private/tmp/owned",
                "document_name": "cu-mvp-textedit-01.txt", "directory_dev": 3,
                "directory_ino": 4, "target_file_absent": true, "issued_unix_ms": NOW
            },
            "requested_contents": CONTENT
        })
    }

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(payload);
        bytes
    }

    fn read_payload(payload: &[u8]) -> Result<OwnedFirstSaveBootstrap, String> {
        OwnedFirstSaveBootstrap::read_at(&mut &frame(payload)[..], NOW)
    }

    #[test]
    fn exact_bootstrap_shape_is_accepted_and_leaves_the_next_frame_unread() {
        let payload = serde_json::to_vec(&payload()).unwrap();
        let mut bytes = frame(&payload);
        bytes.extend_from_slice(b"NEXT");
        let mut input = &bytes[..];
        let bootstrap = OwnedFirstSaveBootstrap::read_at(&mut input, NOW).unwrap();
        assert_eq!(bootstrap.0.registration.pid, 1234);
        assert_eq!(bootstrap.0.requested_contents, CONTENT);
        assert_eq!(input, b"NEXT");
    }

    #[test]
    fn shape_freshness_and_private_frame_bounds_are_strict() {
        let mut unknown = payload();
        unknown["extra"] = json!(true);
        assert!(read_payload(serde_json::to_string(&unknown).unwrap().as_bytes()).is_err());

        let mut missing = payload();
        missing
            .as_object_mut()
            .unwrap()
            .remove("requested_contents");
        assert!(read_payload(serde_json::to_string(&missing).unwrap().as_bytes()).is_err());

        let mut duplicate = serde_json::to_string(&payload()).unwrap();
        duplicate.pop();
        duplicate.push_str(", \"requested_contents\":\"other\"}");
        assert!(read_payload(duplicate.as_bytes()).is_err());

        for issued in [NOW - 5_001, NOW + 1_001] {
            let mut stale = payload();
            stale["registration"]["issued_unix_ms"] = json!(issued);
            assert!(read_payload(serde_json::to_string(&stale).unwrap().as_bytes()).is_err());
        }

        let mut invalid_contents = payload();
        invalid_contents["requested_contents"] = json!("\u{0000}");
        assert!(
            read_payload(serde_json::to_string(&invalid_contents).unwrap().as_bytes()).is_err()
        );

        assert!(OwnedFirstSaveBootstrap::read_at(&mut &[0, 0, 0, 0][..], NOW).is_err());
        assert!(OwnedFirstSaveBootstrap::read_at(&mut &[0, 0, 0, 2, b'{'][..], NOW).is_err());
        let oversized = ((MAX_BOOTSTRAP_BYTES + 1) as u32).to_be_bytes();
        assert!(OwnedFirstSaveBootstrap::read_at(&mut &oversized[..], NOW).is_err());
    }

    #[test]
    fn malformed_payloads_and_debug_do_not_disclose_requested_text_or_registration() {
        let mut private = payload();
        private["requested_contents"] = json!("private customer text");
        // The text is valid but bounded; the wrapper and registration debug
        // representations must remain redacted.
        let bytes = serde_json::to_vec(&private).unwrap();
        let value = OwnedFirstSaveBootstrap::read_at(&mut &frame(&bytes)[..], NOW).unwrap();
        let debug = format!("{value:?} {:?}", value.0.registration);
        assert!(!debug.contains("private customer text"));
        assert!(!debug.contains("/private/tmp/owned"));

        let malformed = br#"{"registration":{"output_directory":"/private/customer"},"requested_contents":"secret"}"#;
        let error = match OwnedFirstSaveBootstrap::read_at(&mut &frame(malformed)[..], NOW) {
            Ok(_) => panic!("malformed first-save bootstrap was accepted"),
            Err(error) => error,
        };
        assert_eq!(error, INVALID);
        assert!(!error.contains("customer"));
    }
}
