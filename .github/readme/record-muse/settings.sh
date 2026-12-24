# Everything a storyboard may want to change. Set any of these in the environment to override it.

# What the person says, on each side. The first is the sentence in the README's "Try it".
: "${SENTENCE:=npm test fails. Have Muse fix it with Dalan.}"
: "${MUSE_LINE:=Take the next Dalan job.}"
: "${MODEL:=sonnet}"
# Typed in Claude Code before the sentence and after the answer, so that the test results are on screen. Empty for none.
# A failing `npm test` in the example prints more than 50 lines, mostly stack traces. The first seven are the three
# tests and how many passed and failed. (`head` would close the pipe early, and Node then prints a crash of its own.)
: "${BEFORE_COMMAND=!npm test | sed -n 1,7p}"
: "${AFTER_COMMAND=!npm test | sed -n 1,7p}"

# Who does the work. The trial calls its worker "hosted", and from this version on it also answers to "Muse". An older
# Dalan refuses that name, so take.sh stops on one.
: "${WORKER:=hosted}"
: "${NEED_VERSION:=0.9.115}"

# Words in the picture.
: "${LEFT_TITLE:=Claude Code, on your computer}"
[ -n "${RIGHT_TITLE:-}" ] || RIGHT_TITLE="Muse, in Meta's cloud"
[ -n "${LABEL_FAST:-}" ] || LABEL_FAST='sped up {n}×'

# Seconds in the picture for each stretch of the run. A stretch never plays slower than it happened.
: "${PICTURE_LEAD:=3}"    # the failing tests, before anything is typed
: "${PICTURE_ASK:=4}"     # the sentence is typed
: "${PICTURE_SEND:=2}"    # until the job is queued
: "${PICTURE_SAY:=3}"     # the line is typed to Muse
: "${PICTURE_WORK:=5}"    # until Muse has finished
: "${PICTURE_BACK:=5}"    # until Claude Code has answered and the tests have run
: "${PICTURE_HOLD:=4}"    # the end frame

# Sizes. The terminal in characters, the browser page in points, the two pictures in points (drawn twice as large).
# The terminal is taller than its window on purpose: nothing scrolls out of it, so the end frame can show the request.
: "${COLUMNS_PANE:=62}" "${ROWS_PANE:=90}"
: "${RIGHT_SIZE:=692x640}"
: "${RIGHT_CROP:=}"                  # x,y,w,h of the page, to leave out a header with a name or a picture in it
: "${WIDE_CANVAS:=1440x720}"         # 16:8
: "${PHONE_CANVAS:=720x540}"         # 4:3, the two windows stacked
: "${PHONE_CUT_BOTTOM:=60}"          # points of the page's bottom that the phone's end frame leaves out: where one types

# The right window: a Chrome window with its own profile, where a person signs in to Muse once.
: "${MUSE_URL:=https://muse.ai/}"
: "${BROWSER_PROFILE:=$HOME/.local/share/dalan-recording/browser}"
: "${TYPE_IN_BROWSER:=1}"            # 0: the person types the line to Muse; take.sh says when

# The bridge of a real take: the home given to `dalan try --public --home ...`.
: "${REAL_HOME:=$HOME/dalan-trial}"

# The stand-in of a rehearsal: the name it signs in with, so that the sentence finds it, and how long it waits.
: "${STANDIN_NAME:=Muse}"
: "${STANDIN_PICKUP:=4}" "${STANDIN_WORK:=20}"

: "${LIMIT:=900}"                    # the longest a job may take, in seconds
# Claude Code may not list other jobs: their titles could show on screen.
: "${HIDDEN_TOOLS:=mcp__dalan__dalan_inbox mcp__dalan__dalan_jobs mcp__dalan__dalan_status}"
# Claude Code moves a tool call that runs past two minutes into the background and ends its turn. In a rehearsal it then
# said the worker had not taken the job, although it had. 0 keeps it waiting; set it empty to leave Claude Code as it is.
: "${BACKGROUND_AFTER_MS=0}"

# The browser that draws the pictures, when playwright has not downloaded its own.
: "${CHROME:=$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | tail -1)}"
: "${PRIVATE_WORDS:=}"               # more words that void a take, as a regular expression: your name, your organisation
: "${DALAN_SPEC:=@tnunamak/dalan@latest}"

export SENTENCE MUSE_LINE MODEL BEFORE_COMMAND AFTER_COMMAND WORKER NEED_VERSION STANDIN_NAME LEFT_TITLE RIGHT_TITLE LABEL_FAST \
  PICTURE_LEAD PICTURE_ASK PICTURE_SEND PICTURE_SAY PICTURE_WORK PICTURE_BACK PICTURE_HOLD \
  COLUMNS_PANE ROWS_PANE RIGHT_SIZE RIGHT_CROP WIDE_CANVAS PHONE_CANVAS PHONE_CUT_BOTTOM MUSE_URL BROWSER_PROFILE TYPE_IN_BROWSER \
  REAL_HOME STANDIN_PICKUP STANDIN_WORK LIMIT HIDDEN_TOOLS BACKGROUND_AFTER_MS CHROME PRIVATE_WORDS DALAN_SPEC
