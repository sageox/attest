Feature: Order submission

  # EXIT CLASS: executor error — the dispatched executor THROWS, so the failure
  # is machinery rather than a business verdict: the envelope is `failed` with
  # an `attest.runtime.verb-threw` diagnostic naming the executor's own message.
  Scenario: The order executor loses the fulfilment queue
    When Tina submits an order
