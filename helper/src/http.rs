use std::time::Duration;

use reqwest::{Client, RequestBuilder};
use serde_json::Value;

pub fn client() -> reqwest::Result<Client> {
    Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("sharkord-rpc-helper/", env!("CARGO_PKG_VERSION")))
        .build()
}

pub async fn bytes(request: RequestBuilder, limit: usize) -> Result<Vec<u8>, String> {
    let mut response = request
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.without_url().to_string())?;
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| e.without_url().to_string())?
    {
        if chunk.len() > limit - body.len() {
            return Err("response too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub async fn json(request: RequestBuilder, limit: usize) -> Result<Value, String> {
    let body = bytes(request, limit).await?;
    if body.len() > 64 * 1024 {
        return tokio::task::spawn_blocking(move || serde_json::from_slice(&body))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string());
    }
    serde_json::from_slice(&body).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn limits_chunked_responses_and_rejects_http_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let client = Client::builder().no_proxy().build().unwrap();
        let server = tokio::spawn(async move {
            for status in ["200 OK", "200 OK", "503 Unavailable"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut headers = BufReader::new(&mut socket).lines();
                while let Some(line) = headers.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                }
                let response = format!("HTTP/1.1 {status}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n");
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        assert_eq!(bytes(client.get(&url), 4).await.unwrap(), b"abcd");
        assert_eq!(
            bytes(client.get(&url), 3).await.unwrap_err(),
            "response too large"
        );
        assert!(bytes(client.get(&url), 4)
            .await
            .unwrap_err()
            .contains("503"));
        server.await.unwrap();
    }
}
