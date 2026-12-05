Feature: Asking Claude Code a question in its terminal UI

  Scenario: Sam gets an answer from Claude Code
    Given Sam opens Claude Code
    When Sam asks Claude Code "Reply with exactly one word: ready"
    Then Sam sees Claude Code finish answering
