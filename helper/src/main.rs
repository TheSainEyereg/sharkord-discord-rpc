fn main() {
    println!("sharkord-rpc-helper {}", env!("CARGO_PKG_VERSION"));
}

#[cfg(test)]
mod tests {
    #[test]
    fn prints_a_version() {
        assert!(!env!("CARGO_PKG_VERSION").is_empty());
    }
}
