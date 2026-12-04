//! Exercise reqwest's actual default provider, without installing a process-wide
//! rustls provider or supplying a custom client TLS configuration.

use std::{io, net::SocketAddr, sync::Arc, time::Duration};

use rustls::{NamedGroup, ProtocolVersion, ServerConfig, crypto::aws_lc_rs};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    task::JoinHandle,
};

type Handshake = JoinHandle<io::Result<(ProtocolVersion, NamedGroup)>>;

async fn server(classical_only: bool) -> (SocketAddr, reqwest::Certificate, Handshake) {
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".into()]).expect("test certificate");
    let trusted_cert = reqwest::Certificate::from_der(cert.der()).expect("DER certificate");
    let mut provider = aws_lc_rs::default_provider();
    if classical_only {
        provider.kx_groups = vec![aws_lc_rs::kx_group::X25519];
    }
    let config = ServerConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("TLS 1.3")
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )
        .expect("server identity");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let task = tokio::spawn(async move {
        tokio::time::timeout(Duration::from_secs(10), async move {
            let (socket, _) = listener.accept().await?;
            let mut stream = tokio_rustls::TlsAcceptor::from(Arc::new(config))
                .accept(socket)
                .await?;
            let connection = stream.get_ref().1;
            let negotiated = (
                connection.protocol_version().expect("negotiated version"),
                connection
                    .negotiated_key_exchange_group()
                    .expect("negotiated group")
                    .name(),
            );
            let mut request = [0; 4];
            stream.read_exact(&mut request).await?;
            assert_eq!(&request, b"GET ");
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await?;
            stream.shutdown().await?;
            Ok(negotiated)
        })
        .await
        .expect("bounded test server")
    });
    (address, trusted_cert, task)
}

fn client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
}

#[tokio::test]
async fn default_http_client_prefers_hybrid_key_exchange() {
    assert_eq!(
        aws_lc_rs::default_provider().kx_groups[0].name(),
        NamedGroup::X25519MLKEM768,
        "normal dependencies must enable the hybrid preference"
    );
    let (address, cert, task) = server(false).await;
    let response = client()
        .tls_certs_only([cert])
        .build()
        .expect("client")
        .get(format!("https://localhost:{}/", address.port()))
        .send()
        .await
        .expect("trusted HTTPS request");
    assert_eq!(response.text().await.expect("body"), "ok");
    assert_eq!(
        task.await.expect("server task").expect("TLS handshake"),
        (ProtocolVersion::TLSv1_3, NamedGroup::X25519MLKEM768)
    );
}

#[tokio::test]
async fn default_http_client_retains_classical_server_compatibility() {
    let (address, cert, task) = server(true).await;
    let response = client()
        .tls_certs_only([cert])
        .build()
        .expect("client")
        .get(format!("https://localhost:{}/", address.port()))
        .send()
        .await
        .expect("classical HTTPS request");
    assert_eq!(response.text().await.expect("body"), "ok");
    assert_eq!(
        task.await.expect("server task").expect("TLS handshake"),
        (ProtocolVersion::TLSv1_3, NamedGroup::X25519)
    );
}

#[tokio::test]
async fn default_http_client_rejects_untrusted_certificates() {
    let (address, _, task) = server(false).await;
    let error = client()
        .build()
        .expect("client")
        .get(format!("https://localhost:{}/", address.port()))
        .send()
        .await
        .expect_err("self-signed certificate must be rejected");
    assert!(error.is_connect());
    assert!(task.await.expect("server task").is_err());
}

#[tokio::test]
async fn default_http_client_rejects_wrong_hostnames() {
    let (address, cert, task) = server(false).await;
    let error = client()
        .tls_certs_only([cert])
        .build()
        .expect("client")
        .get(format!("https://{address}/"))
        .send()
        .await
        .expect_err("localhost certificate must not authenticate an IP address");
    assert!(error.is_connect());
    assert!(task.await.expect("server task").is_err());
}
