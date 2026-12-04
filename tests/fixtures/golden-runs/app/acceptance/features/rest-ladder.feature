Feature: Orders API

  # EXIT CLASS: REST ladder — a real two-hop HTTP round trip (302 → 200) against
  # the generator's loopback stub, so the report carries the request/response
  # ladder the rest-api executor records as its evidence.
  Scenario: The orders endpoint redirects to its canonical path
    When Tina lists the orders through the API
