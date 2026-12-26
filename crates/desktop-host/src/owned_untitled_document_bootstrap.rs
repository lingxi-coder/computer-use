//! A bounded, private startup prefix issued by Electron main for owned
//! document observation. This is never part of a desktop Envelope.

use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentRegistration;
use zeroize::Zeroizing;

const INVALID: &str = "invalid private untitled document registration";

pub struct OwnedUntitledDocumentBootstrap(OwnedUntitledDocumentRegistration);

impl OwnedUntitledDocumentBootstrap {
    /// Read one 4-byte big-endian length-prefixed registration from the
    /// supervisor's private stdin pipe.
    pub fn read(reader: &mut impl Read) -> Result<Self, String> {
        let registration = Self::decode(reader)?;
        // Measure freshness after the bounded payload has actually arrived.
        let now_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| INVALID.to_string())?
            .as_millis()
            .try_into()
            .map_err(|_| INVALID.to_string())?;
        registration
            .validate_at(now_unix_ms)
            .map_err(|_| INVALID.to_string())?;
        Ok(Self(registration))
    }

    #[cfg(test)]
    fn read_at(reader: &mut impl Read, now_unix_ms: u64) -> Result<Self, String> {
        let registration = Self::decode(reader)?;
        registration
            .validate_at(now_unix_ms)
            .map_err(|_| INVALID.to_string())?;
        Ok(Self(registration))
    }

    fn decode(reader: &mut impl Read) -> Result<OwnedUntitledDocumentRegistration, String> {
        let mut length = [0; 4];
        reader
            .read_exact(&mut length)
            .map_err(|_| INVALID.to_string())?;
        let length = u32::from_be_bytes(length) as usize;
        if length == 0 || length > 8192 {
            return Err(INVALID.into());
        }
        let mut bytes = Zeroizing::new(vec![0; length]);
        reader
            .read_exact(&mut bytes)
            .map_err(|_| INVALID.to_string())?;
        let registration: OwnedUntitledDocumentRegistration =
            serde_json::from_slice(&bytes).map_err(|_| INVALID.to_string())?;
        Ok(registration)
    }

    pub fn into_registration(self) -> Box<OwnedUntitledDocumentRegistration> {
        Box::new(self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: u64 = 1_800_000_000_000;

    fn valid_payload() -> serde_json::Value {
        json!({
            "kind": "untitled_textedit_v1", "version": 1,
            "registration_id": "123e4567-e89b-42d3-a456-426614174000",
            "task_id": "TEXTEDIT-01", "pid": 1234,
            "start_seconds": 1_700_000_000, "start_micros": 123456,
            "executable_path": "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
            "bundle_id": "com.apple.TextEdit", "output_directory": "/private/tmp/owned",
            "document_name": "cu-mvp-textedit-01.txt", "target_file_absent": true,
            "directory_dev": 3, "directory_ino": 4, "issued_unix_ms": NOW,
        })
    }

    fn framed(payload: &[u8]) -> Vec<u8> {
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(payload);
        bytes
    }

    fn read_payload(payload: &[u8]) -> Result<OwnedUntitledDocumentBootstrap, String> {
        OwnedUntitledDocumentBootstrap::read_at(&mut &framed(payload)[..], NOW)
    }

    #[test]
    fn exact_registration_shape_is_accepted_without_consuming_the_next_frame() {
        let payload = serde_json::to_vec(&valid_payload()).unwrap();
        let mut bytes = framed(&payload);
        bytes.extend_from_slice(b"NEXT");
        let mut input = &bytes[..];
        let bootstrap = OwnedUntitledDocumentBootstrap::read_at(&mut input, NOW).unwrap();
        assert_eq!(bootstrap.0.pid, 1234);
        assert_eq!(input, b"NEXT");
    }

    #[test]
    fn strict_shape_freshness_and_frame_bounds_are_required() {
        let payload = serde_json::to_vec(&valid_payload()).unwrap();
        let duplicate = format!(
            "{} , \"pid\":1234}}",
            String::from_utf8(payload[..payload.len() - 1].to_vec()).unwrap()
        );
        assert!(read_payload(duplicate.as_bytes()).is_err());

        let mut unknown = valid_payload();
        unknown["extra"] = json!(true);
        assert!(read_payload(serde_json::to_string(&unknown).unwrap().as_bytes()).is_err());

        let mut missing = valid_payload();
        missing.as_object_mut().unwrap().remove("output_directory");
        assert!(read_payload(serde_json::to_string(&missing).unwrap().as_bytes()).is_err());

        for issued in [NOW - 5_001, NOW + 1_001] {
            let mut stale = valid_payload();
            stale["issued_unix_ms"] = json!(issued);
            assert!(read_payload(serde_json::to_string(&stale).unwrap().as_bytes()).is_err());
        }

        assert!(OwnedUntitledDocumentBootstrap::read_at(&mut &[0, 0, 0, 0][..], NOW).is_err());
        assert!(
            OwnedUntitledDocumentBootstrap::read_at(&mut &[0, 0, 0, 2, b'{'][..], NOW).is_err()
        );
        let oversized = ((8192 + 1) as u32).to_be_bytes();
        assert!(OwnedUntitledDocumentBootstrap::read_at(&mut &oversized[..], NOW).is_err());
    }

    #[test]
    fn failures_and_debug_never_reveal_the_document_identity() {
        let mut payload = valid_payload();
        payload["output_directory"] = json!("/private/customer-secret");
        let bytes = serde_json::to_vec(&payload).unwrap();
        let bootstrap =
            OwnedUntitledDocumentBootstrap::read_at(&mut &framed(&bytes)[..], NOW).unwrap();
        let debug = format!("{:?}", bootstrap.0);
        assert!(debug.contains("[redacted]"));
        assert!(!debug.contains("customer-secret"));
        assert!(!debug.contains(&"f".repeat(64)));

        let malformed = br#"{"document_path":"/private/customer-secret/document.txt","document_sha256":"private-hash"}"#;
        let err = match OwnedUntitledDocumentBootstrap::read_at(&mut &framed(malformed)[..], NOW) {
            Ok(_) => panic!("malformed registration was accepted"),
            Err(err) => err,
        };
        assert!(!err.contains("customer-secret"));
        assert!(!err.contains("private-hash"));
    }
}
