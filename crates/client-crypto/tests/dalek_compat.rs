//! Ed25519 keys/signatures and X25519 agreements frozen from ed25519-dalek 2.2
//! and x25519-dalek 2.0 (curve25519-dalek 4) must reproduce byte-for-byte on
//! the dalek 3 crates (curve25519-dalek 5).

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use serde_json::Value;
use x25519_dalek::{PublicKey, StaticSecret};

const FIXTURE: &str = include_str!("../../../testdata/curve25519-dalek-4-compat-v1.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("parse fixture")
}

fn array<const N: usize>(value: &Value) -> [u8; N] {
    STANDARD_NO_PAD
        .decode(value.as_str().expect("base64 string"))
        .expect("decode base64")
        .try_into()
        .expect("fixed-size value")
}

fn bytes(value: &Value) -> Vec<u8> {
    STANDARD_NO_PAD
        .decode(value.as_str().expect("base64 string"))
        .expect("decode base64")
}

#[test]
fn ed25519_dalek_2_2_keys_and_signatures_are_reproduced_and_verify_strictly() {
    let fixture = fixture();
    let cases = fixture["ed25519Dalek22"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let signing = SigningKey::from_bytes(&array(&case["seedB64"]));
        let public: [u8; 32] = array(&case["publicKeyB64"]);
        let message = bytes(&case["messageB64"]);
        let signature: [u8; 64] = array(&case["signatureB64"]);

        assert_eq!(signing.verifying_key().to_bytes(), public);
        assert_eq!(signing.sign(&message).to_bytes(), signature);

        let verifying = VerifyingKey::from_bytes(&public).expect("public key");
        let signature = Signature::from_bytes(&signature);
        verifying
            .verify_strict(&message, &signature)
            .expect("2.2-era signature verifies strictly");
        assert!(verifying.verify_strict(b"tampered", &signature).is_err());
    }
}

#[test]
fn x25519_dalek_2_0_agreement_is_reproduced() {
    let fixture = fixture();
    let case = &fixture["x25519Dalek20"];
    let secret = StaticSecret::from(array::<32>(&case["secretB64"]));
    assert_eq!(
        PublicKey::from(&secret).to_bytes(),
        array::<32>(&case["publicKeyB64"])
    );
    let peer = PublicKey::from(array::<32>(&case["peerPublicKeyB64"]));
    assert_eq!(
        secret.diffie_hellman(&peer).to_bytes(),
        array::<32>(&case["sharedSecretB64"])
    );
}
