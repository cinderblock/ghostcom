// Module path includes the src/go subdirectory because Go derives
// import paths from the repository layout, and this is a monorepo:
//
//     go get github.com/cinderblock/node-null/src/go
//
// Deliberately no `require` block. Everything the binding needs is
// syscall plus a few kernel32 entry points resolved with LazyDLL, so
// the module has zero dependencies and no cgo — one pure artifact,
// cross-compiles anywhere, and ARM64 comes free.
module github.com/cinderblock/node-null/src/go

go 1.21
