Feature: Greeting board

  # Two scenarios with distinct personas so a single run can MIX failure modes:
  # Casey provisions fine but her business assertion fails (ATTEST_FIXTURE_FAIL_POST);
  # Drew's session standup fails (ATTEST_FIXTURE_FAIL_BOOT_PERSONA=drew). That mix
  # exercises exec's all-vs-mixed exit-code discriminator (must be RUN_FAILED, 4).

  Scenario: Casey posts a greeting
    When Casey posts a greeting
    Then Casey should see a welcome note

  Scenario: Drew posts a greeting
    When Drew posts a greeting
    Then Drew should see a welcome note
