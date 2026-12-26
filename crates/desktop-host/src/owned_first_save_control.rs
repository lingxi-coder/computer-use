//! Private, bounded Main–Host control for first-save authorization and handoff.
//! No payload in this module is accepted through desktop Operator IPC.
use interaction_contracts::desktop::device::Receipt;
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveExecutionRequest, OwnedFirstSavePromotionChallenge,
    OwnedFirstSavePromotionCompletion,
};
use interaction_engine::engine::owned_revisit::{OwnedRevisitChallenge, OwnedRevisitCompletion};
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::UnixStream;

pub const VERSION: u16 = 1;
const MAX_BYTES: usize = 64 * 1024;
const INVALID: &str = "invalid private first-save control";

pub fn open_inherited_fd3() -> Result<UnixStream, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/fd/3")
        .map_err(|_| INVALID.to_string())?;
    if !file
        .metadata()
        .map_err(|_| INVALID.to_string())?
        .file_type()
        .is_socket()
    {
        return Err(INVALID.into());
    }
    let descriptor: OwnedFd = file.into();
    Ok(UnixStream::from(descriptor))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum HostMessage {
    #[serde(rename = "first_save_authorize")]
    Authorize {
        version: u16,
        request_id: String,
        request: Box<OwnedFirstSaveExecutionRequest>,
    },
    #[serde(rename = "first_save_receipt")]
    Receipt {
        version: u16,
        request_id: String,
        intent_id: String,
        receipt: Box<Receipt>,
    },
    #[serde(rename = "first_save_promote")]
    Promote {
        version: u16,
        request_id: String,
        challenge: Box<OwnedFirstSavePromotionChallenge>,
    },
    #[serde(rename = "first_save_watch_handoff")]
    WatchHandoff { version: u16, request_id: String },
    #[serde(rename = "first_save_revisit")]
    Revisit {
        version: u16,
        request_id: String,
        challenge: Box<OwnedRevisitChallenge>,
    },
    #[serde(rename = "first_save_abort")]
    Abort {
        version: u16,
        request_id: String,
        reason_code: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum MainMessage {
    #[serde(rename = "first_save_authorized")]
    Authorized {
        version: u16,
        request_id: String,
        accepted: bool,
    },
    #[serde(rename = "first_save_receipt_accepted")]
    ReceiptAccepted {
        version: u16,
        request_id: String,
        accepted: bool,
    },
    #[serde(rename = "first_save_promoted")]
    Promoted {
        version: u16,
        request_id: String,
        completion: Box<OwnedFirstSavePromotionCompletion>,
        new_device_token: String,
        new_source_token: String,
    },
    #[serde(rename = "first_save_watch_ready")]
    WatchReady {
        version: u16,
        request_id: String,
        accepted: bool,
    },
    #[serde(rename = "first_save_revisited")]
    Revisited {
        version: u16,
        request_id: String,
        completion: Box<OwnedRevisitCompletion>,
        new_device_token: String,
        new_source_token: String,
    },
    #[serde(rename = "first_save_rejected")]
    Rejected {
        version: u16,
        request_id: String,
        reason_code: String,
    },
}
impl MainMessage {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Authorized { request_id, .. }
            | Self::ReceiptAccepted { request_id, .. }
            | Self::Promoted { request_id, .. }
            | Self::WatchReady { request_id, .. }
            | Self::Revisited { request_id, .. }
            | Self::Rejected { request_id, .. } => request_id,
        }
    }
    fn version(&self) -> u16 {
        match self {
            Self::Authorized { version, .. }
            | Self::ReceiptAccepted { version, .. }
            | Self::Promoted { version, .. }
            | Self::WatchReady { version, .. }
            | Self::Revisited { version, .. }
            | Self::Rejected { version, .. } => *version,
        }
    }
    fn validate(&self) -> Result<(), String> {
        if self.version() != VERSION || !valid_id(self.request_id()) {
            return Err(INVALID.into());
        }
        if let Self::Promoted {
            new_device_token,
            new_source_token,
            ..
        }
        | Self::Revisited {
            new_device_token,
            new_source_token,
            ..
        } = self
            && (!valid_token(new_device_token)
                || !valid_token(new_source_token)
                || new_device_token == new_source_token)
        {
            return Err(INVALID.into());
        }
        if let Self::Rejected { reason_code, .. } = self
            && !valid_id(reason_code)
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
}
fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
}
fn valid_token(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
pub fn read_main(reader: &mut impl Read) -> Result<MainMessage, String> {
    let mut size = [0; 4];
    reader
        .read_exact(&mut size)
        .map_err(|_| INVALID.to_string())?;
    let size = u32::from_be_bytes(size) as usize;
    if size == 0 || size > MAX_BYTES {
        return Err(INVALID.into());
    }
    let mut bytes = vec![0; size];
    reader
        .read_exact(&mut bytes)
        .map_err(|_| INVALID.to_string())?;
    let message: MainMessage = serde_json::from_slice(&bytes).map_err(|_| INVALID.to_string())?;
    message.validate()?;
    Ok(message)
}
pub fn write_host(writer: &mut impl Write, message: &HostMessage) -> Result<(), String> {
    let bytes = serde_json::to_vec(message).map_err(|_| INVALID.to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(INVALID.into());
    }
    writer
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .map_err(|_| INVALID.to_string())?;
    writer.write_all(&bytes).map_err(|_| INVALID.to_string())?;
    writer.flush().map_err(|_| INVALID.to_string())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn frame(value: &str) -> Vec<u8> {
        let mut bytes = (value.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(value.as_bytes());
        bytes
    }
    #[test]
    fn exact_reply_is_bounded_and_leaves_the_next_frame_untouched() {
        let mut bytes = frame(
            r#"{"type":"first_save_authorized","version":1,"request_id":"request-1","accepted":true}"#,
        );
        bytes.extend_from_slice(b"NEXT");
        let mut input = bytes.as_slice();
        assert!(matches!(
            read_main(&mut input).unwrap(),
            MainMessage::Authorized { accepted: true, .. }
        ));
        assert_eq!(input, b"NEXT");
        assert!(read_main(&mut &(MAX_BYTES as u32 + 1).to_be_bytes()[..]).is_err());
    }
    #[test]
    fn unknown_fields_and_protocol_drift_cannot_authorize_input() {
        for value in [
            r#"{"type":"first_save_authorized","version":2,"request_id":"r","accepted":true}"#,
            r#"{"type":"first_save_authorized","version":1,"request_id":"r","accepted":true,"intent":{}}"#,
            r#"{"type":"first_save_authorized","version":1,"request_id":"","accepted":true}"#,
        ] {
            assert!(read_main(&mut frame(value).as_slice()).is_err());
        }
    }

    fn reopened_reply() -> serde_json::Value {
        let file = serde_json::json!({"dev":1,"ino":2,"size":3,"sha256":"a".repeat(64),"mtime_ns":"10","ctime_ns":"11"});
        serde_json::json!({
            "type":"first_save_revisited","version":1,"request_id":"revisit-1",
            "new_device_token":"b".repeat(64),"new_source_token":"c".repeat(64),
            "completion":{
                "version":1,"transition_id":"11111111-1111-4111-8111-111111111111",
                "root_task_id":"root-1","task_revision":1,"root_epoch":1,
                "new_registration":{
                    "version":1,"registration_id":"22222222-2222-4222-8222-222222222222",
                    "pid":42,"start_seconds":1,"start_micros":2,
                    "executable_path":"/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
                    "bundle_id":"com.apple.TextEdit","document_path":"/private/tmp/output/cu-mvp-textedit-01.txt",
                    "document_sha256":"a".repeat(64),"document_dev":1,"document_ino":2,
                    "directory_dev":1,"directory_ino":4,"issued_unix_ms":1000
                },
                "file_lineage":{"directory_dev":1,"directory_ino":4,
                    "before_close":file,"after_close":file,"after_reopen":file},
                "new_device_session_epoch":3,"reopen_boundary_ms":200,"clock_domain":"macos/1/monotonic"
            }
        })
    }

    #[test]
    fn revisit_reply_is_exact_and_cannot_smuggle_extra_authority_or_reuse_tokens() {
        let value = reopened_reply();
        let mut bytes = frame(&value.to_string());
        bytes.extend_from_slice(b"NEXT");
        let mut input = bytes.as_slice();
        assert!(matches!(
            read_main(&mut input).unwrap(),
            MainMessage::Revisited { .. }
        ));
        assert_eq!(input, b"NEXT");
        for field in ["new_device_token", "new_source_token"] {
            let mut invalid = value.clone();
            invalid[field] = serde_json::json!("short");
            assert!(read_main(&mut frame(&invalid.to_string()).as_slice()).is_err());
        }
        let mut duplicate = value.clone();
        duplicate["new_source_token"] = duplicate["new_device_token"].clone();
        assert!(read_main(&mut frame(&duplicate.to_string()).as_slice()).is_err());
        for pointer in [
            "/input_grant",
            "/completion/authorization",
            "/completion/new_registration/permit",
        ] {
            let mut invalid = value.clone();
            let (parent, field) = pointer.rsplit_once('/').unwrap();
            invalid
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(field.into(), serde_json::json!(true));
            assert!(read_main(&mut frame(&invalid.to_string()).as_slice()).is_err());
        }
    }
}
