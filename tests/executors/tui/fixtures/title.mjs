// Sets the window title twice (OSC 2, then OSC 0); the second one wins.
process.stdin.setRawMode(true);
process.stdout.write("\x1b]2;Deploying\x07working\r\n\x1b]0;Deploy finished\x1b\\done\r\n");
process.stdout.write("\x1b]7501;state=done\x07");
process.stdin.resume();
