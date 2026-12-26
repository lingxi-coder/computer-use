//! Bounded private Main-to-Device bootstrap for the dedicated TextEdit
//! first-save route. It is read before public Configure and never enters the
//! generic owned-document profile.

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
