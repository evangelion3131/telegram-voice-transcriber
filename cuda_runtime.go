package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxCudaRuntimeArchiveSize = 2 << 30
const maxCudaRuntimeExpandedSize = 4 << 30

func prepareCudaRuntime() {
	if os.Getenv("GIGAAM_WORKER") == "" || os.Getenv("GIGAAM_CUDA_LIB_DIR") != "" {
		return
	}
	assetName, ok := cudaRuntimeAssetName(runtime.GOOS, runtime.GOARCH)
	if !ok || releaseTag == "dev" || cudaRuntimeSHA256 == "" || strings.ContainsAny(releaseTag, `/\`) {
		return
	}
	if !hasNvidiaGPU() {
		log.Printf("NVIDIA GPU not detected; CUDA runtime download skipped")
		return
	}
	log.Printf("NVIDIA GPU detected; preparing optional CUDA runtime")

	cache, err := os.UserCacheDir()
	if err != nil {
		log.Printf("cannot locate user cache; CUDA runtime download skipped: %v", err)
		return
	}
	cacheDir := filepath.Join(
		cache, "telegram-voice-transcriber", "cuda", releaseTag,
		runtime.GOOS+"-"+runtime.GOARCH, cudaRuntimeSHA256,
	)
	assetURL := fmt.Sprintf(
		"https://github.com/evangelion3131/telegram-voice-transcriber/releases/download/%s/%s",
		url.PathEscape(releaseTag),
		assetName,
	)
	libDir, err := installCudaRuntime(
		context.Background(), http.DefaultClient, assetURL, cacheDir, cudaRuntimeSHA256, runtime.GOOS,
	)
	if err != nil {
		log.Printf("CUDA runtime setup failed; continuing with CPU fallback: %v", err)
		return
	}
	if err := os.Setenv("GIGAAM_CUDA_LIB_DIR", libDir); err != nil {
		log.Printf("cannot configure CUDA runtime path; continuing with CPU fallback: %v", err)
		return
	}
	log.Printf("CUDA runtime ready at %s", libDir)
}

func cudaRuntimeAssetName(goos, goarch string) (string, bool) {
	if goarch != "amd64" {
		return "", false
	}
	switch goos {
	case "windows":
		return "telegram-voice-transcriber-cuda-runtime-windows-x64.zip", true
	case "linux":
		return "telegram-voice-transcriber-cuda-runtime-linux-x86_64.tar.gz", true
	default:
		return "", false
	}
}

func hasNvidiaGPU() bool {
	if _, err := exec.LookPath("nvidia-smi"); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "nvidia-smi", "-L").Output()
	return err == nil && strings.TrimSpace(string(output)) != ""
}

func installCudaRuntime(
	ctx context.Context,
	client *http.Client,
	assetURL, cacheDir, expectedSHA256, goos string,
) (string, error) {
	libDir := filepath.Join(cacheDir, "lib")
	if cudaRuntimeReady(libDir, goos) {
		log.Printf("using cached CUDA runtime at %s", libDir)
		return libDir, nil
	}
	if _, err := os.Stat(libDir); err == nil {
		return "", fmt.Errorf("incomplete CUDA runtime cache at %s", libDir)
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("inspect CUDA runtime cache: %w", err)
	}
	if err := os.MkdirAll(cacheDir, 0700); err != nil {
		return "", fmt.Errorf("create CUDA runtime cache: %w", err)
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL, nil)
	if err != nil {
		return "", fmt.Errorf("create CUDA runtime download request: %w", err)
	}
	response, err := client.Do(request)
	if err != nil {
		return "", fmt.Errorf("download CUDA runtime: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download CUDA runtime: HTTP %s", response.Status)
	}
	if response.ContentLength > maxCudaRuntimeArchiveSize {
		return "", fmt.Errorf("CUDA runtime archive exceeds the 2 GiB safety limit")
	}
	log.Printf("downloading CUDA runtime (%s)", formatBytes(response.ContentLength))

	archiveFile, err := os.CreateTemp(cacheDir, ".cuda-runtime-*.download")
	if err != nil {
		return "", fmt.Errorf("create temporary CUDA runtime archive: %w", err)
	}
	archivePath := archiveFile.Name()
	defer os.Remove(archivePath)

	progress := newCopyProgress("Downloading CUDA runtime", response.ContentLength)
	hasher := sha256.New()
	downloaded, copyErr := io.Copy(
		progress.writer(io.MultiWriter(archiveFile, hasher)),
		io.LimitReader(response.Body, maxCudaRuntimeArchiveSize+1),
	)
	closeErr := archiveFile.Close()
	complete := copyErr == nil && closeErr == nil &&
		downloaded <= maxCudaRuntimeArchiveSize &&
		(response.ContentLength < 0 || downloaded == response.ContentLength)
	progress.finish(complete)
	if copyErr != nil {
		return "", fmt.Errorf("download CUDA runtime: %w", copyErr)
	}
	if closeErr != nil {
		return "", fmt.Errorf("close CUDA runtime archive: %w", closeErr)
	}
	if downloaded > maxCudaRuntimeArchiveSize {
		return "", fmt.Errorf("CUDA runtime archive exceeds the 2 GiB safety limit")
	}
	if response.ContentLength >= 0 && downloaded != response.ContentLength {
		return "", fmt.Errorf("incomplete CUDA runtime download: received %s of %s",
			formatBytes(downloaded), formatBytes(response.ContentLength))
	}
	if actual := hex.EncodeToString(hasher.Sum(nil)); actual != expectedSHA256 {
		return "", fmt.Errorf("CUDA runtime SHA-256 mismatch: got %s", actual)
	}

	temporaryDir, err := os.MkdirTemp(cacheDir, ".cuda-runtime-*.extract")
	if err != nil {
		return "", fmt.Errorf("create temporary CUDA runtime directory: %w", err)
	}
	defer os.RemoveAll(temporaryDir)

	switch goos {
	case "windows":
		log.Printf("extracting CUDA runtime libraries")
		if err := extractCudaZip(archivePath, temporaryDir); err != nil {
			return "", err
		}
	case "linux":
		log.Printf("extracting CUDA runtime libraries")
		if err := extractCudaTar(archivePath, temporaryDir); err != nil {
			return "", err
		}
	default:
		return "", fmt.Errorf("unsupported CUDA runtime platform %q", goos)
	}
	if !cudaRuntimeReady(temporaryDir, goos) {
		return "", fmt.Errorf("CUDA runtime archive is missing required libraries")
	}
	if err := os.Rename(temporaryDir, libDir); err != nil {
		if cudaRuntimeReady(libDir, goos) {
			return libDir, nil
		}
		return "", fmt.Errorf("install CUDA runtime cache: %w", err)
	}
	return libDir, nil
}

func extractCudaZip(archivePath, destination string) error {
	file, err := os.Open(archivePath)
	if err != nil {
		return fmt.Errorf("open CUDA runtime archive: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("inspect CUDA runtime archive: %w", err)
	}
	archive, err := zip.NewReader(file, info.Size())
	if err != nil {
		return fmt.Errorf("read CUDA runtime ZIP: %w", err)
	}

	var total int64
	for _, entry := range archive.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		if !safeLibraryFilename(entry.Name) {
			return fmt.Errorf("unsafe filename in CUDA runtime archive: %q", entry.Name)
		}
		if entry.UncompressedSize64 > uint64(maxCudaRuntimeExpandedSize) ||
			total > maxCudaRuntimeExpandedSize-int64(entry.UncompressedSize64) {
			return fmt.Errorf("CUDA runtime archive expands beyond the 4 GiB safety limit")
		}
		total += int64(entry.UncompressedSize64)
	}
	progress := newCopyProgress("Extracting CUDA runtime", total)
	complete := false
	defer func() { progress.finish(complete) }()
	for _, entry := range archive.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		if entry.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("unexpected symlink in Windows CUDA runtime archive: %q", entry.Name)
		}
		source, err := entry.Open()
		if err != nil {
			return fmt.Errorf("open CUDA runtime library %q: %w", entry.Name, err)
		}
		destinationPath := filepath.Join(destination, entry.Name)
		target, err := os.OpenFile(destinationPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			source.Close()
			return fmt.Errorf("create CUDA runtime library %q: %w", entry.Name, err)
		}
		_, copyErr := io.Copy(progress.writer(target), source)
		sourceCloseErr := source.Close()
		targetCloseErr := target.Close()
		if copyErr != nil {
			return fmt.Errorf("extract CUDA runtime library %q: %w", entry.Name, copyErr)
		}
		if sourceCloseErr != nil {
			return fmt.Errorf("close CUDA runtime library %q: %w", entry.Name, sourceCloseErr)
		}
		if targetCloseErr != nil {
			return fmt.Errorf("close extracted CUDA runtime library %q: %w", entry.Name, targetCloseErr)
		}
	}
	complete = true
	return nil
}

func extractCudaTar(archivePath, destination string) error {
	file, err := os.Open(archivePath)
	if err != nil {
		return fmt.Errorf("open CUDA runtime archive: %w", err)
	}
	defer file.Close()
	gzipReader, err := gzip.NewReader(file)
	if err != nil {
		return fmt.Errorf("read CUDA runtime gzip archive: %w", err)
	}
	defer gzipReader.Close()
	reader := tar.NewReader(gzipReader)
	progress := newCopyProgress("Extracting CUDA runtime", -1)
	complete := false
	defer func() { progress.finish(complete) }()
	var total int64
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("read CUDA runtime TAR: %w", err)
		}
		if !safeLibraryFilename(header.Name) {
			return fmt.Errorf("unsafe filename in CUDA runtime archive: %q", header.Name)
		}
		target := filepath.Join(destination, header.Name)
		switch header.Typeflag {
		case tar.TypeReg, tar.TypeRegA:
			if header.Size < 0 || header.Size > maxCudaRuntimeExpandedSize-total {
				return fmt.Errorf("CUDA runtime archive expands beyond the 4 GiB safety limit")
			}
			total += header.Size
			output, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				return fmt.Errorf("create CUDA runtime library %q: %w", header.Name, err)
			}
			copied, copyErr := io.Copy(progress.writer(output), io.LimitReader(reader, header.Size))
			closeErr := output.Close()
			if copyErr != nil {
				return fmt.Errorf("extract CUDA runtime library %q: %w", header.Name, copyErr)
			}
			if copied != header.Size {
				return fmt.Errorf("incomplete CUDA runtime library %q: received %s of %s",
					header.Name, formatBytes(copied), formatBytes(header.Size))
			}
			if closeErr != nil {
				return fmt.Errorf("close extracted CUDA runtime library %q: %w", header.Name, closeErr)
			}
		case tar.TypeSymlink:
			if !safeLibraryFilename(header.Linkname) {
				return fmt.Errorf("unsafe symlink in CUDA runtime archive: %q", header.Linkname)
			}
			if err := os.Symlink(header.Linkname, target); err != nil {
				return fmt.Errorf("create CUDA runtime symlink %q: %w", header.Name, err)
			}
		default:
			return fmt.Errorf("unsupported entry in CUDA runtime archive: %q", header.Name)
		}
	}
	complete = true
	return nil
}

func safeLibraryFilename(name string) bool {
	return name != "" && name != "." && name != ".." &&
		filepath.Base(name) == name && !strings.ContainsAny(name, `/\:`) &&
		!strings.ContainsRune(name, '\x00')
}

func cudaRuntimeReady(directory, goos string) bool {
	required := []string{"libcublas.so.12", "libcudart.so.12", "libcurand.so.10", "libcudnn.so.9", "libcufft.so.11"}
	if goos == "windows" {
		required = []string{"cublas64_12.dll", "cudart64_12.dll", "curand64_10.dll", "cudnn64_9.dll", "cufft64_11.dll"}
	} else if goos != "linux" {
		return false
	}
	for _, name := range required {
		info, err := os.Stat(filepath.Join(directory, name))
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	return true
}

type copyProgress struct {
	label   string
	total   int64
	copied  atomic.Int64
	stop    chan struct{}
	stopped chan struct{}
	once    sync.Once
}

func newCopyProgress(label string, total int64) *copyProgress {
	progress := &copyProgress{
		label:   label,
		total:   total,
		stop:    make(chan struct{}),
		stopped: make(chan struct{}),
	}
	go func() {
		defer close(progress.stopped)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				copied := progress.copied.Load()
				if progress.total > 0 {
					log.Printf("%s: %.1f%% (%s / %s)", progress.label,
						100*float64(copied)/float64(progress.total), formatBytes(copied), formatBytes(progress.total))
				} else {
					log.Printf("%s: %s", progress.label, formatBytes(copied))
				}
			case <-progress.stop:
				return
			}
		}
	}()
	return progress
}

func (p *copyProgress) writer(destination io.Writer) io.Writer {
	return progressWriter{destination: destination, progress: p}
}

func (p *copyProgress) finish(complete bool) {
	p.once.Do(func() {
		close(p.stop)
		<-p.stopped
		copied := p.copied.Load()
		status := "stopped"
		if complete {
			status = "complete"
		}
		if p.total > 0 {
			log.Printf("%s %s: %.1f%% (%s / %s)", p.label, status,
				100*float64(copied)/float64(p.total), formatBytes(copied), formatBytes(p.total))
		} else {
			log.Printf("%s %s: %s", p.label, status, formatBytes(copied))
		}
	})
}

type progressWriter struct {
	destination io.Writer
	progress    *copyProgress
}

func (w progressWriter) Write(data []byte) (int, error) {
	written, err := w.destination.Write(data)
	w.progress.copied.Add(int64(written))
	return written, err
}

func formatBytes(bytes int64) string {
	if bytes < 0 {
		return "unknown size"
	}
	const mib = 1 << 20
	return fmt.Sprintf("%.1f MiB", float64(bytes)/mib)
}
