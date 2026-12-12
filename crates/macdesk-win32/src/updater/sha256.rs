use anyhow::Result;
use windows::Win32::Foundation::NTSTATUS;
use windows::Win32::Security::Cryptography::{BCRYPT_ALG_HANDLE, BCRYPT_HASH_HANDLE};

fn nt(what: &str, status: NTSTATUS) -> Result<()> {
    if status.0 >= 0 {
        Ok(())
    } else {
        Err(anyhow::anyhow!(
            "{what} 失败 (NTSTATUS 0x{:08X})",
            status.0 as u32
        ))
    }
}

/// Stream the open file through Windows CNG. Each native handle is released
/// after the fallible operation, including on read or hash errors.
pub(super) fn hash_file(file: &mut std::fs::File) -> Result<[u8; 32]> {
    use windows::Win32::Security::Cryptography::{
        BCRYPT_SHA256_ALGORITHM, BCryptCloseAlgorithmProvider, BCryptOpenAlgorithmProvider,
    };

    let mut provider = BCRYPT_ALG_HANDLE::default();
    nt("BCryptOpenAlgorithmProvider(SHA256)", unsafe {
        BCryptOpenAlgorithmProvider(
            &mut provider,
            BCRYPT_SHA256_ALGORITHM,
            None,
            Default::default(),
        )
    })?;
    let hashed = hash_stream(file, provider);
    // Cleanup path: a failing close has nothing useful to report.
    let _ = unsafe { BCryptCloseAlgorithmProvider(provider, 0) };
    hashed
}

/// Feeds `file` through a fresh SHA-256 hash on `provider`.
fn hash_stream(file: &mut std::fs::File, provider: BCRYPT_ALG_HANDLE) -> Result<[u8; 32]> {
    use windows::Win32::Security::Cryptography::{BCryptCreateHash, BCryptDestroyHash};

    let mut hash = BCRYPT_HASH_HANDLE::default();
    // Windows 7 and newer manage the hash object if no buffer is supplied.
    nt("BCryptCreateHash", unsafe {
        BCryptCreateHash(provider, &mut hash, None, None, 0)
    })?;
    let result = hash_chunks(file, hash);
    // Cleanup path: a failing destroy has nothing useful to report.
    let _ = unsafe { BCryptDestroyHash(hash) };
    result
}

fn hash_chunks(file: &mut std::fs::File, hash: BCRYPT_HASH_HANDLE) -> Result<[u8; 32]> {
    use windows::Win32::Security::Cryptography::{BCryptFinishHash, BCryptHashData};

    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = std::io::Read::read(file, &mut buf)?;
        if n == 0 {
            break;
        }
        nt("BCryptHashData", unsafe {
            BCryptHashData(hash, &buf[..n], 0)
        })?;
    }
    let mut digest = [0u8; 32];
    nt("BCryptFinishHash", unsafe {
        BCryptFinishHash(hash, &mut digest, 0)
    })?;
    Ok(digest)
}
