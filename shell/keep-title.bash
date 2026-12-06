# Keep My Desk: terminal tabs keep their last title after a restart.
#
# Ptyxis reopens your tabs with the titles they had, but Ubuntu's default
# prompt replaces every title with "user@host: folder" as soon as the shell
# starts. This leaves the title alone until you run a command in the tab,
# then goes back to the usual "user@host: folder".
#
# Sourced from ~/.bashrc, after the prompt is set up.

case "$TERM" in
xterm*|rxvt*|vte*) ;;
*) return 0 ;;
esac

# Take the title part out of the prompt; __kmd_title sets it instead.
PS1=${PS1#'\[\e]0;'*'\a\]'}

__kmd_cmdno='\#'

__kmd_title() {
    if [[ -z ${__kmd_ran-} ]]; then
        # First prompt: remember where the counters start, keep the title.
        if [[ -z ${__kmd_hist-} ]]; then
            __kmd_hist=$HISTCMD
            __kmd_cmd=${__kmd_cmdno@P}
            return
        fi
        # Nothing has run yet (Enter on an empty line doesn't count). The
        # history number catches most commands; the command number catches
        # ones history skips (repeats, or starting with a space).
        if (( HISTCMD == __kmd_hist && ${__kmd_cmdno@P} <= __kmd_cmd )); then
            return
        fi
        __kmd_ran=1
    fi
    printf '\e]0;%s\a' "${debian_chroot:+($debian_chroot)}${USER}@${HOSTNAME%%.*}: ${PWD/#$HOME/\~}"
}

if [[ ${PROMPT_COMMAND-} != *__kmd_title* ]]; then
    PROMPT_COMMAND="__kmd_title${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
fi
