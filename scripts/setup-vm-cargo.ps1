<#
.SYNOPSIS
    Set up .cargo/config.toml for building on the GhostCOM-Test VM.
    
    This VM doesn't have Visual Studio installed, so it uses xwin + rust-lld
    as a cross-compilation environment. This script creates the cargo config
    that points to the correct paths.
    
    On machines with Visual Studio, this script is NOT needed.
#>

$cargoDir = Join-Path $PSScriptRoot "..\.cargo"
New-Item -ItemType Directory -Path $cargoDir -Force | Out-Null

$config = @"
[target.x86_64-pc-windows-msvc]
linker = "C:/Users/test/.rustup/toolchains/stable-x86_64-pc-windows-msvc/lib/rustlib/x86_64-pc-windows-msvc/bin/rust-lld.exe"
rustflags = [
  "-L", "native=C:/winsdk/sdk/lib/um/x86_64",
  "-L", "native=C:/winsdk/crt/lib/x86_64",
  "-L", "native=C:/winsdk/sdk/lib/ucrt/x86_64",
]
"@

$configPath = Join-Path $cargoDir "config.toml"
Set-Content -Path $configPath -Value $config -Encoding UTF8
Write-Host "Created $configPath for VM build environment"
