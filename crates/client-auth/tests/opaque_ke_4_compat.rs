//! OPAQUE records and transcripts frozen from opaque-ke 4.0.1
//! (curve25519-dalek 4) must keep working with the opaque-ke 5 client suite
//! the CLI ships, and with a server built on the same suite.

use std::convert::Infallible;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use opaque_ke::{
    CredentialFinalization, CredentialRequest, Identifiers, ServerLogin, ServerLoginParameters,
    ServerRegistration, ServerSetup,
};
use rand::rand_core::UnwrapErr;
use rand::rngs::SysRng;
use rand::{TryCryptoRng, TryRng};
use sealtask_client_auth::{
    ClientCipherSuite, opaque_login_finish_with_export_key, opaque_login_start,
};
use serde_json::Value;

const FIXTURE: &str = include_str!("../../../testdata/curve25519-dalek-4-compat-v1.json");

/// Hands out a recorded byte stream in order, replaying the server's
/// randomness from the opaque-ke 4.0.1 transcript.
struct ReplayRng {
    bytes: Vec<u8>,
    offset: usize,
}

impl ReplayRng {
    fn take(&mut self, dst: &mut [u8]) {
        let end = self.offset + dst.len();
        dst.copy_from_slice(
            self.bytes
                .get(self.offset..end)
                .expect("server consumed more randomness than opaque-ke 4.0.1 did"),
        );
        self.offset = end;
    }
}

impl TryRng for ReplayRng {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut bytes = [0; 4];
        self.take(&mut bytes);
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut bytes = [0; 8];
        self.take(&mut bytes);
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        self.take(dst);
        Ok(())
    }
}

impl TryCryptoRng for ReplayRng {}

fn fixture() -> Value {
    serde_json::from_str::<Value>(FIXTURE).expect("parse fixture")["opaqueKe4"].clone()
}

fn bytes(value: &Value) -> Vec<u8> {
    STANDARD_NO_PAD
        .decode(value.as_str().expect("base64 string"))
        .expect("decode base64")
}

fn text(value: &Value) -> &str {
    value.as_str().expect("utf-8 string")
}

fn params(fixture: &Value) -> ServerLoginParameters<'_, '_> {
    ServerLoginParameters {
        context: None,
        identifiers: Identifiers {
            client: Some(text(&fixture["clientIdentifierUtf8"]).as_bytes()),
            server: Some(text(&fixture["serverIdentifierUtf8"]).as_bytes()),
        },
    }
}

fn setup(fixture: &Value) -> ServerSetup<ClientCipherSuite> {
    let raw = bytes(&fixture["serverSetupB64"]);
    let setup = ServerSetup::<ClientCipherSuite>::deserialize(&raw).expect("4.0.1 server setup");
    assert_eq!(setup.serialize().as_slice(), raw.as_slice());
    setup
}

fn password_file(fixture: &Value) -> ServerRegistration<ClientCipherSuite> {
    let raw = bytes(&fixture["registration"]["passwordFileB64"]);
    let file =
        ServerRegistration::<ClientCipherSuite>::deserialize(&raw).expect("4.0.1 password file");
    assert_eq!(file.serialize().as_slice(), raw.as_slice());
    file
}

#[test]
fn cli_client_logs_in_against_a_4_0_1_server_setup_and_password_file() {
    let fixture = fixture();
    assert_eq!(text(&fixture["serverIdentifierUtf8"]), "worklist.api");
    let email = text(&fixture["clientIdentifierUtf8"]);
    let password = text(&fixture["passwordUtf8"]);
    let setup = setup(&fixture);

    let (client_state, credential_request) = opaque_login_start(password).expect("login start");
    let login = ServerLogin::start(
        &mut UnwrapErr(SysRng),
        &setup,
        Some(password_file(&fixture)),
        CredentialRequest::deserialize(&bytes_from_client(&credential_request))
            .expect("credential request"),
        text(&fixture["credentialIdentifierUtf8"]).as_bytes(),
        params(&fixture),
    )
    .expect("server login start");

    let finish = opaque_login_finish_with_export_key(
        client_state,
        email,
        password,
        &STANDARD_NO_PAD.encode(login.message.serialize()),
    )
    .expect("client login finish");
    assert_eq!(
        finish.export_key.as_bytes().as_slice(),
        bytes(&fixture["registration"]["exportKeyB64"]).as_slice(),
        "the export key that wraps the data key must not change"
    );

    let finalization =
        CredentialFinalization::deserialize(&bytes_from_client(&finish.client_finish_message))
            .expect("credential finalization");
    login
        .state
        .finish(finalization, params(&fixture))
        .expect("server accepts the upgraded client");
}

#[test]
fn wrong_password_is_rejected_against_a_4_0_1_password_file() {
    let fixture = fixture();
    let setup = setup(&fixture);
    let (client_state, credential_request) =
        opaque_login_start("not the fixture password").expect("login start");
    let login = ServerLogin::start(
        &mut UnwrapErr(SysRng),
        &setup,
        Some(password_file(&fixture)),
        CredentialRequest::deserialize(&bytes_from_client(&credential_request))
            .expect("credential request"),
        text(&fixture["credentialIdentifierUtf8"]).as_bytes(),
        params(&fixture),
    )
    .expect("server login start");

    assert!(
        opaque_login_finish_with_export_key(
            client_state,
            text(&fixture["clientIdentifierUtf8"]),
            "not the fixture password",
            &STANDARD_NO_PAD.encode(login.message.serialize()),
        )
        .is_err()
    );
}

#[test]
fn recorded_4_0_1_login_transcript_replays_byte_for_byte() {
    let fixture = fixture();
    let login = &fixture["login"];
    let setup = setup(&fixture);

    let mut rng = ReplayRng {
        bytes: bytes(&login["serverRngBytesB64"]),
        offset: 0,
    };
    let start = ServerLogin::start(
        &mut rng,
        &setup,
        Some(password_file(&fixture)),
        CredentialRequest::deserialize(&bytes(&login["credentialRequestB64"]))
            .expect("4.0.1 credential request"),
        text(&fixture["credentialIdentifierUtf8"]).as_bytes(),
        params(&fixture),
    )
    .expect("server login start");
    assert_eq!(
        rng.offset,
        rng.bytes.len(),
        "randomness consumption changed"
    );
    assert_eq!(
        start.message.serialize().as_slice(),
        bytes(&login["credentialResponseB64"]).as_slice(),
        "KE2 for a recorded KE1 and server randomness must be byte-identical"
    );
    assert_eq!(
        start.state.serialize().as_slice(),
        bytes(&login["serverStateB64"]).as_slice()
    );

    let finish = start
        .state
        .finish(
            CredentialFinalization::deserialize(&bytes(&login["credentialFinalizationB64"]))
                .expect("4.0.1 credential finalization"),
            params(&fixture),
        )
        .expect("upgraded server accepts the 4.0.1 client's KE3");
    assert_eq!(
        finish.session_key.as_slice(),
        bytes(&login["sessionKeyB64"]).as_slice()
    );
}

#[test]
fn server_state_saved_by_4_0_1_finishes_after_the_upgrade() {
    let fixture = fixture();
    let login = &fixture["login"];
    let state = ServerLogin::<ClientCipherSuite>::deserialize(&bytes(&login["serverStateB64"]))
        .expect("4.0.1 server login state");
    let finish = state
        .finish(
            CredentialFinalization::deserialize(&bytes(&login["credentialFinalizationB64"]))
                .expect("4.0.1 credential finalization"),
            params(&fixture),
        )
        .expect("finish a login started before the upgrade");
    assert_eq!(
        finish.session_key.as_slice(),
        bytes(&login["sessionKeyB64"]).as_slice()
    );
}

fn bytes_from_client(encoded: &str) -> Vec<u8> {
    STANDARD_NO_PAD
        .decode(encoded)
        .expect("decode client message")
}
