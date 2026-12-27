#ifndef PWRAGENT_LINK_H
#define PWRAGENT_LINK_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// A direct QUIC link to the computer, for the records of one PWF3 session.
///
/// It knows nothing of the session. Its records are encrypted end to end before
/// they come here, and the link is trusted no more than the relay is.
typedef struct PwrLink PwrLink;

enum {
  /// A setup message for the computer, to send inside the session.
  PWR_LINK_SIGNAL = 0,
  /// The link is up. The text names the path: "direct-lan" or "direct-wan".
  PWR_LINK_UP = 1,
  /// The path changed.
  PWR_LINK_PATH = 2,
  PWR_LINK_RECORD = 3,
  /// The oldest unanswered record was taken.
  PWR_LINK_SENT = 4,
  /// The last event. The text names the reason.
  PWR_LINK_ENDED = 5,
};

/// Called on another thread, one call at a time, in order. The bytes are valid
/// only during the call. It must not call back into this library.
typedef void (*PwrLinkEvent)(void *context, uint32_t kind, const uint8_t *bytes, size_t length);

/// `servers`: the service's ICE servers as JSON, `[{"urls": [], "username": "", "credential": ""}]`.
PwrLink *pwr_link_start(const uint8_t *servers, size_t length, bool loopback, void *context, PwrLinkEvent event);
/// A setup message from the computer.
void pwr_link_signal(PwrLink *link, const uint8_t *bytes, size_t length);
/// False when the link cannot take a record now. PWR_LINK_SENT follows each one it takes.
bool pwr_link_send(PwrLink *link, const uint8_t *bytes, size_t length);
/// Allow one more PWR_LINK_RECORD.
void pwr_link_read(PwrLink *link);
/// Ends the link and frees it. No event arrives after this returns.
void pwr_link_stop(PwrLink *link);

#endif
