/* MIT, Copyright (c) 2026 PwrDrvr LLC.
 * Read one already-authorized canonical source path. Traverse from the volume
 * root by directory handle. A link at any step fails closed.
 */
#define OUTLINE_MAX_BYTES (4 * 1024 * 1024)
enum { OUTLINE_INVALID_SOURCE = 4 };

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>

static int outline_open(marker_directory parent, marker_char *leaf, HANDLE *file, size_t *size) {
  enum marker_status status = marker_open_relative(parent, leaf, FALSE,
    FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, file);
  if (status != MARKER_OK) return status;
  FILE_ATTRIBUTE_TAG_INFO attributes;
  LARGE_INTEGER length;
  if (GetFileInformationByHandleEx(*file, FileAttributeTagInfo, &attributes, sizeof(attributes))
    && !(attributes.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE))
    && GetFileType(*file) == FILE_TYPE_DISK && GetFileSizeEx(*file, &length)
    && length.QuadPart >= 0 && length.QuadPart <= OUTLINE_MAX_BYTES) {
    *size = (size_t)length.QuadPart;
    return MARKER_OK;
  }
  CloseHandle(*file);
  return OUTLINE_INVALID_SOURCE;
}

static int outline_read(HANDLE file, char *buffer, size_t capacity) {
  DWORD received;
  return ReadFile(file, buffer, (DWORD)capacity, &received, NULL) ? (int)received : -1;
}
#else
static int outline_open(int parent, const char *leaf, int *file, size_t *size) {
  *file = openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
  if (*file < 0) return MARKER_ERROR;
  struct stat info;
  if (fstat(*file, &info) == 0 && S_ISREG(info.st_mode)
    && info.st_size >= 0 && info.st_size <= OUTLINE_MAX_BYTES) {
    *size = (size_t)info.st_size;
    return MARKER_OK;
  }
  close(*file);
  return OUTLINE_INVALID_SOURCE;
}

static int outline_read(int file, char *buffer, size_t capacity) {
  ssize_t count;
  do { count = read(file, buffer, capacity); } while (count < 0 && errno == EINTR);
  return (int)count;
}
#endif

static int read_outline_source(const marker_char *root, marker_char *relative) {
  marker_directory parent, file = MARKER_INVALID_DIRECTORY;
  marker_char *leaf = NULL;
  size_t size = 0;
  int status = marker_open_root(root, &parent);
  if (status != MARKER_OK) return status;
  status = marker_leaf_parent(&parent, relative, &leaf);
  if (status == MARKER_OK) status = outline_open(parent, leaf, &file, &size);
  marker_close(parent);
  if (status != MARKER_OK) return status;

  char *bytes = malloc(size + 1);
  size_t used = 0;
  if (!bytes) status = MARKER_ERROR;
  while (status == MARKER_OK && used <= size) {
    int count = outline_read(file, bytes + used, size + 1 - used);
    if (count < 0) status = MARKER_ERROR;
    if (count <= 0) break;
    used += (size_t)count;
  }
  marker_close(file);
  if (used != size) status = OUTLINE_INVALID_SOURCE;
#ifdef _WIN32
  if (_setmode(_fileno(stdout), _O_BINARY) == -1) status = MARKER_ERROR;
#endif
  if (status == MARKER_OK && (fwrite(bytes, 1, size, stdout) != size || fflush(stdout))) status = MARKER_ERROR;
  free(bytes);
  return status;
}
