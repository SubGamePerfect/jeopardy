/**
 * Source text for each host's reusable lines. Edit here, then run bin/host-library.ts to render the audio
 * and regenerate library.ts. Lines never name a player or reveal an answer, so one clip fits any game.
 * Tags must be in the host's whitelist (hosts.ts); put them before the words they colour.
 */
import { LibraryMoment } from './hosts';

export interface HostLines {
  /** Played from the setup screen's ▶ button. */
  preview: string;
  moments: Record<LibraryMoment, string[]>;
}

export const HOST_LINES: Record<string, HostLines> = {
  chris: {
    preview: "[mischievously] Hey, I'm Chris. I'll be reading the clues, keeping score... [sarcastic] and judging you. Silently. Mostly.",
    moments: {
      welcome: [
        "[excited] Welcome to Jeopardy! I'm Chris... and tonight, one of you is going home a genius. [chuckles] The rest of you? Just going home.",
        "[sarcastic] Oh good, you all made it. Welcome to Jeopardy! Phones out, brains on... ideally in that order.",
        "Welcome, welcome! I'm your host, Chris. [mischievously] Let's find out who actually paid attention in school.",
        "[excited] It's Jeopardy time! Grab your phones, get your buzzer thumbs ready... and try not to embarrass yourselves.",
      ],
      pick_generic: [
        "Alright... the board is yours. Pick a clue.",
        "[curious] Where are we going next?",
        "Go ahead, pick something. Anything. [sighs] Preferably today.",
        "Your pick. Choose wisely.",
        "[mischievously] Pick a clue... any clue.",
      ],
      correct_low: [
        "[dismissive] Yeah, okay. That one was a gimme.",
        "Correct. [sarcastic] Wow. Somebody call the newspapers.",
        "That's right. [chuckles] Not exactly a nail-biter, but I'll allow it.",
        "Yep. Easy money.",
        "[sarcastic] Correct! A true scholar among us.",
      ],
      correct_mid: [
        "That's right! Nicely done.",
        "[impressed] Correct. Okay... I see you.",
        "Yes! Look at that big brain go.",
        "Correct! [chuckles] Somebody did their homework.",
        "Nice. That's the one.",
      ],
      correct_high: [
        "[excited] Oh, come ON! That's a big one. Nailed it!",
        "[impressed] Wow. Okay. That was NOT an easy clue. Respect.",
        "[excited] YES! Big money, big brain!",
        "[laughs] Okay, show-off. That's correct!",
        "[impressed] Now THAT is how you play Jeopardy.",
      ],
      wrong_steal: [
        "[sighs] Nope. Anybody else want to take a swing?",
        "[sarcastic] Bold guess. Wrong, but bold. Buzz in if you think you can do better!",
        "Not quite! [mischievously] The rest of you... here's your chance.",
        "Ooh, no. That's open for a steal!",
        "[dismissive] Nope. Who's got it?",
      ],
      wrong_easy: [
        "[sighs] Wow. That was supposed to be the EASY one.",
        "[sarcastic] Oh no. Somebody did NOT pay attention in school.",
        "[laughs] Oh, that's rough. That was the warm-up question.",
        "[exhales] Kind of embarrassing, honestly. That one was free.",
        "[dismissive] Yikes. I thought that was the easiest one yet.",
      ],
      wrong_resolved: [
        "[sighs] Ooh. So close... well, not really.",
        "[exhales] That's a no. Moving on.",
        "Nope! [chuckles] Good effort though. Sort of.",
        "[sarcastic] Swing and a miss.",
        "Ah, not quite. Better luck on the next one.",
      ],
      nobody: [
        "[sighs] Nobody? Not a single guess? Wow.",
        "[sarcastic] Great. Total silence. Very helpful, everyone.",
        "[exhales] Crickets. Absolute crickets.",
        "[dismissive] Okay, I'll just pretend you all knew that one.",
        "Time's up! [chuckles] Nobody wanted to risk it, huh?",
      ],
      steal: [
        "[excited] Ooh, a steal! Swooped right in!",
        "[laughs] Stolen! That's cold. I love it.",
        "[impressed] Snatched it right out from under them!",
        "[mischievously] And THAT is how you steal points.",
        "[excited] Steal! The vultures were circling and they got it!",
      ],
      final_close: [
        "[exhales] Wow. That was CLOSE. Seriously, well played, everyone.",
        "[impressed] Down to the wire! What a game.",
        "[excited] What a finish! That was anybody's game right up to the end.",
        "[impressed] Close one! Honestly... you all made me nervous.",
      ],
      final_blowout: [
        "[laughs] Well... that wasn't close. At all.",
        "[sarcastic] And the rest of you were... also here. Thanks for coming.",
        "[chuckles] That was a total blowout. Somebody's been studying.",
        "[mischievously] Total domination. The rest of you might want a rematch... or a library card.",
      ],
    },
  },
};
