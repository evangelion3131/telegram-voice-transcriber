package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestInstallCudaRuntimeDownloadsAndCachesWindowsZip(t *testing.T) {
	originalLogWriter := log.Writer()
	var logs synchronizedBuffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(originalLogWriter) })

	archive := makeCudaZip(t, []string{
		"cublas64_12.dll",
		"cudart64_12.dll",
		"curand64_10.dll",
		"cudnn64_9.dll",
		"cufft64_11.dll",
	})
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(archive)
	}))
	defer server.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	hash := sha256.Sum256(archive)
	expectedHash := hex.EncodeToString(hash[:])
	libDir, err := installCudaRuntime(
		context.Background(), server.Client(), server.URL, cacheDir, expectedHash, "windows",
	)
	if err != nil {
		t.Fatal(err)
	}
	if !cudaRuntimeReady(libDir, "windows") {
		t.Fatalf("installed CUDA runtime is incomplete at %s", libDir)
	}

	cachedDir, err := installCudaRuntime(
		context.Background(), server.Client(), server.URL, cacheDir, expectedHash, "windows",
	)
	if err != nil {
		t.Fatal(err)
	}
	if cachedDir != libDir {
		t.Fatalf("cached path = %q, want %q", cachedDir, libDir)
	}
	if got := requests.Load(); got != 1 {
		t.Fatalf("download requests = %d, want 1", got)
	}
	if !strings.Contains(logs.String(), "Downloading CUDA runtime complete") ||
		!strings.Contains(logs.String(), "Extracting CUDA runtime complete") {
		t.Fatalf("missing download or extraction progress logs: %s", logs.String())
	}
}

func TestInstallCudaRuntimeRejectsChecksumMismatch(t *testing.T) {
	archive := makeCudaZip(t, []string{
		"cublas64_12.dll",
		"cudart64_12.dll",
		"curand64_10.dll",
		"cudnn64_9.dll",
		"cufft64_11.dll",
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(archive)
	}))
	defer server.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	if _, err := installCudaRuntime(
		context.Background(), server.Client(), server.URL, cacheDir, "wrong-checksum", "windows",
	); err == nil {
		t.Fatal("expected checksum mismatch to fail")
	}
	if _, err := os.Stat(filepath.Join(cacheDir, "lib")); !os.IsNotExist(err) {
		t.Fatalf("unexpected installed runtime after checksum mismatch: %v", err)
	}
}

func TestExtractCudaZipRejectsTraversal(t *testing.T) {
	archive := makeCudaZip(t, []string{"../outside.dll"})
	archivePath := filepath.Join(t.TempDir(), "runtime.zip")
	if err := os.WriteFile(archivePath, archive, 0600); err != nil {
		t.Fatal(err)
	}
	destination := t.TempDir()
	if err := extractCudaZip(archivePath, destination); err == nil {
		t.Fatal("expected unsafe archive path to be rejected")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(destination), "outside.dll")); !os.IsNotExist(err) {
		t.Fatalf("unexpected extracted path outside destination: %v", err)
	}
}

func TestExtractCudaTarCreatesRuntimeSymlinks(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux CUDA archives contain symlinks")
	}
	var data bytes.Buffer
	compressed := gzip.NewWriter(&data)
	writer := tar.NewWriter(compressed)
	files := map[string]string{
		"libcublas.so.12.9.0": "cublas",
		"libcudart.so.12":     "runtime",
		"libcurand.so.10":     "curand",
		"libcudnn.so.9.1":     "cudnn",
		"libcufft.so.11":      "cufft",
	}
	for name, contents := range files {
		if err := writer.WriteHeader(&tar.Header{
			Name: name, Mode: 0600, Size: int64(len(contents)), Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.WriteHeader(&tar.Header{
		Name: "libcublas.so.12", Linkname: "libcublas.so.12.9.0", Mode: 0777, Typeflag: tar.TypeSymlink,
	}); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteHeader(&tar.Header{
		Name: "libcudnn.so.9", Linkname: "libcudnn.so.9.1", Mode: 0777, Typeflag: tar.TypeSymlink,
	}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	archivePath := filepath.Join(t.TempDir(), "runtime.tar")
	if err := os.WriteFile(archivePath, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	destination := t.TempDir()
	if err := extractCudaTar(archivePath, destination); err != nil {
		t.Fatal(err)
	}
	if !cudaRuntimeReady(destination, "linux") {
		t.Fatal("extracted CUDA runtime is missing required libraries")
	}
}

func TestCudaRuntimeRequiresCuFFT(t *testing.T) {
	for goos, libraries := range map[string][]string{
		"windows": {"cublas64_12.dll", "cudart64_12.dll", "curand64_10.dll", "cudnn64_9.dll"},
		"linux":   {"libcublas.so.12", "libcudart.so.12", "libcurand.so.10", "libcudnn.so.9"},
	} {
		t.Run(goos, func(t *testing.T) {
			directory := t.TempDir()
			for _, name := range libraries {
				if err := os.WriteFile(filepath.Join(directory, name), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if cudaRuntimeReady(directory, goos) {
				t.Fatal("runtime without cuFFT was marked ready")
			}
		})
	}
}

type synchronizedBuffer struct {
	mutex sync.Mutex
	data  bytes.Buffer
}

func (b *synchronizedBuffer) Write(value []byte) (int, error) {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	return b.data.Write(value)
}

func (b *synchronizedBuffer) String() string {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	return b.data.String()
}

func makeCudaZip(t *testing.T, names []string) []byte {
	t.Helper()
	var data bytes.Buffer
	writer := zip.NewWriter(&data)
	for _, name := range names {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprint(entry, "library"); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}
