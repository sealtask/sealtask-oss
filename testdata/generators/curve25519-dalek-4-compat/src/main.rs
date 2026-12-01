//! Generates frozen fixtures with the pre-upgrade crypto stack
//! (opaque-ke 4.0.1 / voprf 0.5.0 / curve25519-dalek 4.1.3, strong-box 0.5.1 /
//! x25519-dalek 2.0.1, ed25519-dalek 2.2.0). Output is written to stdout.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use ed25519_dalek::{Signer as _, SigningKey, Verifier as _};
use opaque_ke::key_exchange::tripledh::TripleDh;
use opaque_ke::{
    CipherSuite, ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialFinalization, CredentialRequest,
    CredentialResponse, Identifiers, RegistrationRequest, RegistrationResponse, RegistrationUpload,
    Ristretto255, ServerLogin, ServerLoginParameters, ServerRegistration, ServerSetup,
};
use rand_chacha::ChaCha20Rng;
use rand_core::{CryptoRng, RngCore, SeedableRng};
use serde_json::{Value, json};
use sha2::Sha512;
use strong_box::{SharedStrongBox, SharedStrongBoxKey, StaticStrongBox, StrongBox};

struct Suite;
impl CipherSuite for Suite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, Sha512>;
    type Ksf = Argon2<'static>;
}

const SERVER_ID: &[u8] = b"worklist.api";
const EMAIL: &str = "opaque-v4-fixture@example.com";
const PASSWORD: &str = "correct horse battery staple v4 fixture";

/// Wraps an RNG and records every byte it hands out, in order.
struct RecordingRng<R> {
    inner: R,
    log: Vec<u8>,
}
impl<R: RngCore> RngCore for RecordingRng<R> {
    fn next_u32(&mut self) -> u32 {
        let v = self.inner.next_u32();
        self.log.extend_from_slice(&v.to_le_bytes());
        v
    }
    fn next_u64(&mut self) -> u64 {
        let v = self.inner.next_u64();
        self.log.extend_from_slice(&v.to_le_bytes());
        v
    }
    fn fill_bytes(&mut self, dest: &mut [u8]) {
        self.inner.fill_bytes(dest);
        self.log.extend_from_slice(dest);
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
        self.fill_bytes(dest);
        Ok(())
    }
}
impl<R: CryptoRng> CryptoRng for RecordingRng<R> {}

fn b64(bytes: &[u8]) -> String {
    STANDARD_NO_PAD.encode(bytes)
}

fn client_ksf() -> Argon2<'static> {
    Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        Params::new(65536, 3, 4, None).unwrap(),
    )
}

fn ids() -> Identifiers<'static> {
    Identifiers {
        client: Some(EMAIL.as_bytes()),
        server: Some(SERVER_ID),
    }
}

fn opaque_fixture() -> Value {
    let mut rng = ChaCha20Rng::seed_from_u64(0x5EA1_7A5C_0004_0001);
    let setup = ServerSetup::<Suite>::new(&mut rng);
    let setup_bytes = setup.serialize().to_vec();

    // Registration, exactly as the CLI/iOS clients and the API perform it.
    let reg_start = ClientRegistration::<Suite>::start(&mut rng, PASSWORD.as_bytes()).unwrap();
    let reg_request = reg_start.message.serialize().to_vec();
    let reg_response = ServerRegistration::<Suite>::start(
        &setup,
        RegistrationRequest::deserialize(&reg_request).unwrap(),
        EMAIL.as_bytes(),
    )
    .unwrap()
    .message
    .serialize()
    .to_vec();
    let ksf = client_ksf();
    let reg_finish = reg_start
        .state
        .finish(
            &mut rng,
            PASSWORD.as_bytes(),
            RegistrationResponse::deserialize(&reg_response).unwrap(),
            ClientRegistrationFinishParameters::new(ids(), Some(&ksf)),
        )
        .unwrap();
    let reg_upload = reg_finish.message.serialize().to_vec();
    let password_file =
        ServerRegistration::<Suite>::finish(RegistrationUpload::deserialize(&reg_upload).unwrap())
            .serialize()
            .to_vec();
    let registration_export_key = reg_finish.export_key.to_vec();

    // Login transcript.
    let login_start = ClientLogin::<Suite>::start(&mut rng, PASSWORD.as_bytes()).unwrap();
    let ke1 = login_start.message.serialize().to_vec();
    let mut server_rng = RecordingRng {
        inner: ChaCha20Rng::seed_from_u64(0x5EA1_7A5C_0004_0002),
        log: Vec::new(),
    };
    let server_start = ServerLogin::start(
        &mut server_rng,
        &setup,
        Some(ServerRegistration::<Suite>::deserialize(&password_file).unwrap()),
        CredentialRequest::deserialize(&ke1).unwrap(),
        EMAIL.as_bytes(),
        ServerLoginParameters {
            context: None,
            identifiers: ids(),
        },
    )
    .unwrap();
    let ke2 = server_start.message.serialize().to_vec();
    let server_state = server_start.state.serialize().to_vec();
    let client_finish = login_start
        .state
        .finish(
            &mut rng,
            PASSWORD.as_bytes(),
            CredentialResponse::deserialize(&ke2).unwrap(),
            ClientLoginFinishParameters::new(None, ids(), Some(&ksf)),
        )
        .unwrap();
    let ke3 = client_finish.message.serialize().to_vec();
    let server_finish = ServerLogin::<Suite>::deserialize(&server_state)
        .unwrap()
        .finish(
            CredentialFinalization::deserialize(&ke3).unwrap(),
            ServerLoginParameters {
                context: None,
                identifiers: ids(),
            },
        )
        .unwrap();
    assert_eq!(
        client_finish.session_key.as_slice(),
        server_finish.session_key.as_slice()
    );
    assert_eq!(client_finish.export_key.as_slice(), registration_export_key);

    json!({
        "cipherSuite": "OprfCs=Ristretto255; KeyExchange=TripleDh<Ristretto255, Sha512>; client KSF=Argon2id v0x13 m=65536 t=3 p=4 zero-salt",
        "serverIdentifierUtf8": std::str::from_utf8(SERVER_ID).unwrap(),
        "clientIdentifierUtf8": EMAIL,
        "credentialIdentifierUtf8": EMAIL,
        "passwordUtf8": PASSWORD,
        "serverSetupB64": b64(&setup_bytes),
        "registration": {
            "requestB64": b64(&reg_request),
            "responseB64": b64(&reg_response),
            "uploadB64": b64(&reg_upload),
            "passwordFileB64": b64(&password_file),
            "exportKeyB64": b64(&registration_export_key),
        },
        "login": {
            "credentialRequestB64": b64(&ke1),
            "serverRngBytesB64": b64(&server_rng.log),
            "credentialResponseB64": b64(&ke2),
            "serverStateB64": b64(&server_state),
            "credentialFinalizationB64": b64(&ke3),
            "sessionKeyB64": b64(client_finish.session_key.as_slice()),
            "exportKeyB64": b64(client_finish.export_key.as_slice()),
        },
    })
}

fn static_key(fill: u8) -> strong_box::Key {
    let mut bytes = [0u8; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = fill.wrapping_add(index as u8);
    }
    strong_box::Key::from(Box::new(bytes))
}

fn key_b64(fill: u8) -> String {
    b64(static_key(fill).expose_secret())
}

fn strong_box_fixture() -> Value {
    let current = 0x20;
    let historical = 0x60;
    let plaintext = b"SealTask strong-box 0.5.1 frozen ciphertext";
    let context = "sealtask.compat.strong_box_0_5_1.static";

    let current_box = StaticStrongBox::new(static_key(current), [static_key(current)]);
    let current_ciphertext = current_box.encrypt(plaintext, context).unwrap();
    let historical_box = StaticStrongBox::new(static_key(historical), [static_key(historical)]);
    let historical_ciphertext = historical_box.encrypt(plaintext, context).unwrap();

    let mut private_key = vec![0u8];
    private_key.extend((0..32u8).map(|i| 0xA0u8.wrapping_add(i)));
    let shared_private = SharedStrongBoxKey::try_from(private_key.as_slice()).unwrap();
    let public_key = shared_private.public();
    let shared_public = SharedStrongBoxKey::try_from(public_key.as_slice()).unwrap();
    let shared_context = "sealtask.compat.strong_box_0_5_1.shared";
    let shared_ciphertext = SharedStrongBox::new(shared_public)
        .encrypt(plaintext, shared_context)
        .unwrap();
    assert_eq!(
        SharedStrongBox::new(shared_private)
            .decrypt(&shared_ciphertext, shared_context)
            .unwrap(),
        plaintext
    );

    json!({
        "plaintextB64": b64(plaintext),
        "static": {
            "contextUtf8": context,
            "currentKeyB64": key_b64(current),
            "historicalKeyB64": key_b64(historical),
            "currentKeyCiphertextB64": b64(&current_ciphertext),
            "historicalKeyCiphertextB64": b64(&historical_ciphertext),
        },
        "shared": {
            "contextUtf8": shared_context,
            "privateKeyB64": b64(&private_key),
            "publicKeyB64": b64(&public_key),
            "ciphertextB64": b64(&shared_ciphertext),
        },
    })
}

fn ed25519_fixture() -> Value {
    let cases: Vec<Value> = [0x01u8, 0x7f, 0xd3]
        .iter()
        .enumerate()
        .map(|(index, fill)| {
            let seed: [u8; 32] = core::array::from_fn(|i| fill.wrapping_mul(i as u8 + 1));
            let signing = SigningKey::from_bytes(&seed);
            let message = format!("sealtask.compat.ed25519.v1 case {index}").into_bytes();
            let signature = signing.sign(&message);
            signing
                .verifying_key()
                .verify(&message, &signature)
                .unwrap();
            signing
                .verifying_key()
                .verify_strict(&message, &signature)
                .unwrap();
            json!({
                "seedB64": b64(&seed),
                "publicKeyB64": b64(signing.verifying_key().as_bytes()),
                "messageB64": b64(&message),
                "signatureB64": b64(&signature.to_bytes()),
            })
        })
        .collect();
    Value::Array(cases)
}

fn x25519_fixture() -> Value {
    let secret_bytes: [u8; 32] = core::array::from_fn(|i| 0x11u8.wrapping_mul(i as u8 + 3));
    let peer_bytes: [u8; 32] = core::array::from_fn(|i| 0x5bu8.wrapping_add(i as u8 * 7));
    let secret = x25519_dalek::StaticSecret::from(secret_bytes);
    let peer = x25519_dalek::StaticSecret::from(peer_bytes);
    let peer_public = x25519_dalek::PublicKey::from(&peer);
    let shared = secret.diffie_hellman(&peer_public);
    json!({
        "secretB64": b64(&secret_bytes),
        "publicKeyB64": b64(x25519_dalek::PublicKey::from(&secret).as_bytes()),
        "peerPublicKeyB64": b64(peer_public.as_bytes()),
        "sharedSecretB64": b64(shared.as_bytes()),
    })
}

fn main() {
    let fixture = json!({
        "schemaVersion": 1,
        "description": "Frozen outputs of the pre-curve25519-dalek-5 crypto stack. Generated once with opaque-ke 4.0.1 / voprf 0.5.0 / curve25519-dalek 4.1.3, strong-box 0.5.1 / x25519-dalek 2.0.1, and ed25519-dalek 2.2.0. Never regenerate: these bytes stand in for records and ciphertexts already stored in production.",
        "opaqueKe4": opaque_fixture(),
        "strongBox051": strong_box_fixture(),
        "ed25519Dalek22": ed25519_fixture(),
        "x25519Dalek20": x25519_fixture(),
    });
    println!("{}", serde_json::to_string_pretty(&fixture).unwrap());
}
