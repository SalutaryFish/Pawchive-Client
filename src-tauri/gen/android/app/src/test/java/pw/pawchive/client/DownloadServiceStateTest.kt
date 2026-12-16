package pw.pawchive.client

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadServiceStateTest {
  @Test fun timeoutBlocksWorkerRestartsUntilForeground() {
    val state = DownloadServiceState()
    assertTrue(state.requestStart())
    assertFalse(state.requestStart())
    state.timeout()
    assertFalse(state.requestStart())
    assertTrue(state.resume())
    assertFalse(state.resume())
  }

  @Test fun completedQueueStaysStoppedAfterTimeout() {
    val state = DownloadServiceState()
    state.requestStart()
    state.timeout()
    state.stop()
    assertFalse(state.resume())
    assertTrue(state.requestStart())
  }
}
