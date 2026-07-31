// The module lives in the repo's top-level go/ directory, which is why
// the import path ends in /go:
//
//     go get github.com/cinderblock/ghostcom/go
//
// This is about as short as a monorepo module gets. A vanity domain
// could not improve on it: the go-import meta tag maps a prefix to a
// repository *root*, so any subdirectory survives into the import path
// regardless.
//
// Deliberately no `require` block. Everything the binding needs is
// syscall plus a few kernel32 entry points resolved with LazyDLL, so
// the module has zero dependencies and no cgo — one pure artifact,
// cross-compiles anywhere, and ARM64 comes free.
module github.com/cinderblock/ghostcom/go

go 1.21
