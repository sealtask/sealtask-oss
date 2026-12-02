//! Ciphertexts produced by the registry strong-box 0.5.1 (x25519-dalek 2,
//! curve25519-dalek 4) must stay readable by this fork after the move to
//! x25519-dalek 3 / curve25519-dalek 5.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde_json::Value;
use strong_box::{Key, SharedStrongBox, SharedStrongBoxKey, StaticStrongBox, StrongBox};

const FIXTURE: &str = include_str!("../../../testdata/curve25519-dalek-4-compat-v1.json");

fn fixture() -> Value {
	serde_json::from_str::<Value>(FIXTURE).expect("parse fixture")["strongBox051"].clone()
}

fn bytes(value: &Value) -> Vec<u8> {
	STANDARD_NO_PAD
		.decode(value.as_str().expect("base64 string"))
		.expect("decode base64")
}

fn text(value: &Value) -> &str {
	value.as_str().expect("utf-8 string")
}

fn key(value: &Value) -> Key {
	let raw: [u8; 32] = bytes(value).try_into().expect("32-byte key");
	Key::from(Box::new(raw))
}

#[test]
fn static_strong_box_decrypts_0_5_1_ciphertexts_under_current_and_historical_keys() {
	let fixture = fixture();
	let vector = &fixture["static"];
	let plaintext = bytes(&fixture["plaintextB64"]);
	let context = text(&vector["contextUtf8"]);

	let keyring = StaticStrongBox::new(
		key(&vector["currentKeyB64"]),
		[
			key(&vector["currentKeyB64"]),
			key(&vector["historicalKeyB64"]),
		],
	);
	for ciphertext in ["currentKeyCiphertextB64", "historicalKeyCiphertextB64"] {
		assert_eq!(
			keyring
				.decrypt(bytes(&vector[ciphertext]), context)
				.expect("decrypt 0.5.1 ciphertext"),
			plaintext,
			"{ciphertext}"
		);
	}

	let current_only = StaticStrongBox::new(
		key(&vector["currentKeyB64"]),
		[key(&vector["currentKeyB64"])],
	);
	assert!(
		current_only
			.decrypt(bytes(&vector["historicalKeyCiphertextB64"]), context)
			.is_err()
	);
	assert!(
		keyring
			.decrypt(bytes(&vector["currentKeyCiphertextB64"]), "wrong context")
			.is_err()
	);
}

#[test]
fn shared_strong_box_decrypts_0_5_1_ciphertexts_and_keeps_key_encodings() {
	let fixture = fixture();
	let vector = &fixture["shared"];
	let plaintext = bytes(&fixture["plaintextB64"]);
	let context = text(&vector["contextUtf8"]);
	let private_key = bytes(&vector["privateKeyB64"]);

	let key = SharedStrongBoxKey::try_from(private_key.as_slice()).expect("private key");
	assert_eq!(key.public(), bytes(&vector["publicKeyB64"]));
	assert_eq!(
		secrecy::ExposeSecret::expose_secret(&key.private().expect("private half")),
		private_key.as_slice()
	);

	let shared = SharedStrongBox::new(key);
	assert_eq!(
		shared
			.decrypt(bytes(&vector["ciphertextB64"]), context)
			.expect("decrypt 0.5.1 ciphertext"),
		plaintext
	);
	assert!(
		shared
			.decrypt(bytes(&vector["ciphertextB64"]), "wrong context")
			.is_err()
	);

	// A ciphertext the fork seals to the 0.5.1-era public key opens with the
	// same private key.
	let public = SharedStrongBoxKey::try_from(bytes(&vector["publicKeyB64"]).as_slice())
		.expect("public key");
	let resealed = SharedStrongBox::new(public)
		.encrypt(&plaintext, context)
		.expect("encrypt to public key");
	assert_eq!(
		shared.decrypt(resealed, context).expect("decrypt"),
		plaintext
	);
}
