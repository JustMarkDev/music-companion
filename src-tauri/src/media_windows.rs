use super::MediaState;
use std::{
    cmp::Reverse,
    sync::{Arc, Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs, SessionsChangedEventArgs, TimelinePropertiesChangedEventArgs,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VK_MEDIA_NEXT_TRACK,
    VK_MEDIA_PREV_TRACK, VK_VOLUME_DOWN, VK_VOLUME_UP,
};

const WINDOWS_EPOCH_OFFSET_MS: u64 = 11_644_473_600_000;
static SELECTED_SESSION: OnceLock<Mutex<Option<GlobalSystemMediaTransportControlsSession>>> =
    OnceLock::new();

struct SessionSubscription {
    session: GlobalSystemMediaTransportControlsSession,
    // Windows represents event registration tokens as plain i64.
    _media_properties_token: i64,
    _playback_info_token: i64,
    _timeline_properties_token: i64,
}

pub fn start_event_monitor(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        if let Err(error) = run_event_monitor(app) {
            eprintln!("Unable to subscribe to Windows media events: {error}");
        }
    });
}

/// WMTC event subscriptions are released with the process, so there is nothing
/// to tear down here. macOS needs this hook to stop its helper process.
pub fn shutdown() {}

fn run_event_monitor(app: tauri::AppHandle) -> windows::core::Result<()> {
    let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()?.join()?;
    let subscriptions = Arc::new(Mutex::new(Vec::<SessionSubscription>::new()));
    subscribe_to_sessions(&manager, &app, &subscriptions)?;

    let current_app = app.clone();
    let _current_session_token = manager.CurrentSessionChanged(&TypedEventHandler::<
        GlobalSystemMediaTransportControlsSessionManager,
        CurrentSessionChangedEventArgs,
    >::new(move |_, _| {
        emit_media_change(&current_app, "current-session");
        Ok(())
    }))?;

    let sessions_app = app.clone();
    let sessions_state = subscriptions.clone();
    let _sessions_token = manager.SessionsChanged(&TypedEventHandler::<
        GlobalSystemMediaTransportControlsSessionManager,
        SessionsChangedEventArgs,
    >::new(move |manager, _| {
        if let Some(manager) = &*manager
            && let Err(error) = subscribe_to_sessions(manager, &sessions_app, &sessions_state)
        {
            eprintln!("Unable to refresh Windows media event subscriptions: {error}");
        }
        emit_media_change(&sessions_app, "sessions");
        Ok(())
    }))?;

    println!("[latency] Windows media event monitor ready");
    loop {
        std::thread::park();
    }
}

fn subscribe_to_sessions(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    app: &tauri::AppHandle,
    subscriptions: &Arc<Mutex<Vec<SessionSubscription>>>,
) -> windows::core::Result<()> {
    let sessions = manager.GetSessions()?;
    // A closed session never fires again, so letting go of it releases its handlers
    // instead of collecting one entry for every session of a long-running overlay.
    let live = (0..sessions.Size()?)
        .filter_map(|index| sessions.GetAt(index).ok())
        .collect::<Vec<_>>();
    if let Ok(mut items) = subscriptions.lock() {
        items.retain(|item| live.contains(&item.session));
    }
    for session in live {
        if subscriptions
            .lock()
            .is_ok_and(|items| items.iter().any(|item| item.session == session))
        {
            continue;
        }

        let media_app = app.clone();
        let media_properties_token =
            session.MediaPropertiesChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession,
                MediaPropertiesChangedEventArgs,
            >::new(move |_, _| {
                emit_media_change(&media_app, "media-properties");
                Ok(())
            }))?;

        let playback_app = app.clone();
        let playback_info_token = session.PlaybackInfoChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            PlaybackInfoChangedEventArgs,
        >::new(move |_, _| {
            emit_media_change(&playback_app, "playback-info");
            Ok(())
        }))?;

        // Players announce a jump in position (seeking, a restart) here, which
        // no other event reports.
        let timeline_app = app.clone();
        let timeline_properties_token =
            session.TimelinePropertiesChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession,
                TimelinePropertiesChangedEventArgs,
            >::new(move |_, _| {
                emit_media_change(&timeline_app, "timeline-properties");
                Ok(())
            }))?;

        if let Ok(mut items) = subscriptions.lock() {
            items.push(SessionSubscription {
                session,
                _media_properties_token: media_properties_token,
                _playback_info_token: playback_info_token,
                _timeline_properties_token: timeline_properties_token,
            });
        }
    }
    Ok(())
}

fn emit_media_change(app: &tauri::AppHandle, reason: &str) {
    let _ = app.emit("media-state-changed", reason);
}

pub fn send_transport_control(
    action: &str,
    allow_media_key_fallback: bool,
) -> windows::core::Result<bool> {
    let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()?.join()?;
    let session = selected_session().or_else(|| {
        manager
            .GetCurrentSession()
            .ok()
            .filter(|session| !session_is_game(session))
    });
    let Some(session) = session else {
        println!("[media-control] {action} requested, but no Windows media session is available");
        return Ok(false);
    };
    println!("[media-control] sending {action} to Windows media session");
    let accepted = match action {
        "next" => session.TrySkipNextAsync()?.join(),
        "previous" => session.TrySkipPreviousAsync()?.join(),
        "play/pause" => session.TryTogglePlayPauseAsync()?.join(),
        _ => Ok(false),
    }?;

    if accepted {
        return Ok(true);
    }

    let media_key = match (action, allow_media_key_fallback) {
        ("next", true) => Some(VK_MEDIA_NEXT_TRACK),
        ("previous", true) => Some(VK_MEDIA_PREV_TRACK),
        _ => None,
    };
    let Some(media_key) = media_key else {
        return Ok(false);
    };

    println!("[media-control] Windows session declined {action}; sending media key fallback");
    send_media_key(media_key)?;
    Ok(true)
}

/// Raises (`up`) or lowers the system volume by one step, as the keyboard's volume
/// keys do, so it also shows Windows' own volume flyout.
pub fn change_volume(up: bool) -> windows::core::Result<()> {
    send_media_key(if up { VK_VOLUME_UP } else { VK_VOLUME_DOWN })
}

fn send_media_key(
    key: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY,
) -> windows::core::Result<()> {
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: key,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: key,
                    dwFlags: KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        },
    ];
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent == inputs.len() as u32 {
        Ok(())
    } else {
        Err(windows::core::Error::from_thread())
    }
}

pub fn current_media_state() -> windows::core::Result<MediaState> {
    let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()?.join()?;
    let sessions = manager.GetSessions()?;

    // One session that cannot report its playback (it is closing, or its app
    // crashed) must not hide every other player, so it is left out instead of
    // failing the whole read.
    let mut available = Vec::new();
    let mut playing_count = 0;
    for index in 0..sessions.Size()? {
        let Ok(session) = sessions.GetAt(index) else {
            continue;
        };
        let Some(status) = session_status(&session) else {
            continue;
        };
        let Some(metadata) = session_metadata(&session) else {
            continue;
        };
        let source_app = session
            .SourceAppUserModelId()
            .map(|id| id.to_string_lossy())
            .unwrap_or_default();
        if is_game_session(&source_app, &metadata) {
            continue;
        }
        if status == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing {
            playing_count += 1;
        }
        available.push(AvailableSession {
            session,
            status,
            metadata,
            source_app,
        });
    }

    let retained = selected_session();
    let current = manager.GetCurrentSession().ok();
    let observed = available
        .iter()
        .map(|entry| (entry.session.clone(), entry.status))
        .collect::<Vec<_>>();
    let started = observe_playback(&observed);
    let candidates = available
        .iter()
        .zip(started)
        .map(|(entry, started)| Candidate {
            playing: entry.status
                == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing,
            alive: !matches!(
                entry.status,
                GlobalSystemMediaTransportControlsSessionPlaybackStatus::Closed
                    | GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped
            ),
            has_media: entry.metadata.has_media(),
            browser: is_browser_app(&entry.source_app),
            selected: retained.as_ref() == Some(&entry.session),
            current: current.as_ref() == Some(&entry.session),
            started,
        })
        .collect::<Vec<_>>();

    let picked = pick_session(&candidates).map(|index| &available[index]);
    let Some(picked) = picked else {
        store_selected_session(None);
        return Ok(MediaState::no_session("No session"));
    };
    let session = picked.session.clone();
    store_selected_session(Some(session.clone()));

    let playback = session.GetPlaybackInfo()?;
    let status = playback.PlaybackStatus()?;
    let timeline = session.GetTimelineProperties()?;
    let timeline_position_ms = timespan_to_ms(timeline.Position()?);
    let end_ms = timespan_to_ms(timeline.EndTime()?);
    let playback_rate = playback
        .PlaybackRate()
        .ok()
        .and_then(|value| value.Value().ok());
    let position_ms = current_timeline_position(
        timeline_position_ms,
        timeline.LastUpdatedTime()?.ticks(),
        windows_now_ms(),
        playback_rate.unwrap_or(1.0),
        status == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing,
    );

    Ok(MediaState {
        has_session: true,
        is_playing: status == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing,
        status: format!("{status:?}"),
        title: picked.metadata.title.clone(),
        artist: picked.metadata.artist.clone(),
        album: picked.metadata.album.clone(),
        source_app: picked.source_app.clone(),
        position_ms,
        duration_ms: (end_ms > 0).then_some(end_ms),
        playback_rate,
        playing_session_count: playing_count,
    })
}

struct AvailableSession {
    session: GlobalSystemMediaTransportControlsSession,
    status: GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    metadata: SessionMetadata,
    source_app: String,
}

#[derive(Clone, Debug)]
struct SessionMetadata {
    title: String,
    artist: String,
    album: String,
}

impl SessionMetadata {
    fn has_media(&self) -> bool {
        !self.title.trim().is_empty() || !self.artist.trim().is_empty()
    }
}

/// What the overlay knows about one media session when it picks which to follow.
#[derive(Clone, Copy, Debug)]
struct Candidate {
    playing: bool,
    /// Not closed or stopped: a session that may still resume.
    alive: bool,
    /// Reports a title or an artist.
    has_media: bool,
    browser: bool,
    /// The session the overlay followed on the previous read.
    selected: bool,
    /// The session Windows itself considers current.
    current: bool,
    /// Order in which the session last began playing; 0 when it was already
    /// playing before the overlay started watching.
    started: u64,
}

/// Chooses the session to follow, so the overlay tracks what the listener is
/// actually hearing rather than whichever player registered first.
///
/// 1. Sessions that report nothing, or that are closed, only count when nothing
///    better exists.
/// 2. A playing session beats every idle one, browsers included: YouTube Music
///    and Spotify on the web are players like any other.
/// 3. Among playing sessions the one that started last wins, because that is the
///    one the listener just asked for. Players that were already going when the
///    overlay started, or that started together, keep the session already
///    followed, then Windows' current one, then a desktop app over a browser.
/// 4. With nothing playing the followed session stays on screen, so a paused song
///    keeps its lyrics; a session that appears paused never takes over.
fn pick_session(candidates: &[Candidate]) -> Option<usize> {
    let mut pool = (0..candidates.len()).collect::<Vec<_>>();
    narrow(&mut pool, |index| candidates[index].has_media);
    narrow(&mut pool, |index| candidates[index].alive);
    narrow(&mut pool, |index| candidates[index].playing);

    pool.into_iter().max_by_key(|&index| {
        let candidate = &candidates[index];
        let (first, second) = if candidate.playing {
            (candidate.started, u64::from(candidate.selected))
        } else {
            (u64::from(candidate.selected), candidate.started)
        };
        (
            first,
            second,
            candidate.current,
            !candidate.browser,
            Reverse(index),
        )
    })
}

/// Keeps only the entries `keep` accepts, unless that would leave none.
fn narrow(pool: &mut Vec<usize>, keep: impl Fn(usize) -> bool) {
    if pool.iter().any(|&index| keep(index)) {
        pool.retain(|&index| keep(index));
    }
}

/// How a playback status moves the "is it playing" bit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Activity {
    Playing,
    Idle,
    /// `Opened` and `Changing` pass between tracks and while buffering, so they
    /// say nothing about whether the player has started or stopped.
    Transitional,
}

fn activity(status: GlobalSystemMediaTransportControlsSessionPlaybackStatus) -> Activity {
    match status {
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => Activity::Playing,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused
        | GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped
        | GlobalSystemMediaTransportControlsSessionPlaybackStatus::Closed => Activity::Idle,
        _ => Activity::Transitional,
    }
}

/// Remembers when each session last began playing, which Windows does not report.
struct PlayHistory<K> {
    watching: bool,
    counter: u64,
    entries: Vec<(K, bool, u64)>,
}

impl<K: PartialEq + Clone> PlayHistory<K> {
    const fn new() -> Self {
        Self {
            watching: false,
            counter: 0,
            entries: Vec::new(),
        }
    }

    /// Records one read and returns, per session, the order in which it last
    /// began playing. Sessions that were already playing when the first read
    /// happened have no known start and rank 0, below anything seen starting.
    fn observe(&mut self, sessions: &[(K, Activity)]) -> Vec<u64> {
        let mut starts = Vec::with_capacity(sessions.len());
        for (key, activity) in sessions {
            let index = self.entries.iter().position(|(known, ..)| known == key);
            let index = index.unwrap_or_else(|| {
                // A session met for the first time while already playing began
                // after the overlay started watching, unless this is the first look.
                let playing = *activity == Activity::Playing;
                let started = if playing && self.watching {
                    self.counter += 1;
                    self.counter
                } else {
                    0
                };
                self.entries.push((key.clone(), playing, started));
                self.entries.len() - 1
            });
            let entry = &mut self.entries[index];
            match activity {
                Activity::Playing if !entry.1 => {
                    self.counter += 1;
                    *entry = (key.clone(), true, self.counter);
                }
                Activity::Idle => entry.1 = false,
                _ => {}
            }
            starts.push(entry.2);
        }
        // A closed session never comes back, so its history goes with it.
        self.entries
            .retain(|(known, ..)| sessions.iter().any(|(key, _)| key == known));
        self.watching = true;
        starts
    }
}

static PLAY_HISTORY: Mutex<PlayHistory<GlobalSystemMediaTransportControlsSession>> =
    Mutex::new(PlayHistory::new());

fn observe_playback(
    sessions: &[(
        GlobalSystemMediaTransportControlsSession,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    )],
) -> Vec<u64> {
    let sessions = sessions
        .iter()
        .map(|(session, status)| (session.clone(), activity(*status)))
        .collect::<Vec<_>>();
    PLAY_HISTORY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .observe(&sessions)
}

fn selected_session() -> Option<GlobalSystemMediaTransportControlsSession> {
    SELECTED_SESSION
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()?
        .clone()
}

fn store_selected_session(session: Option<GlobalSystemMediaTransportControlsSession>) {
    if let Ok(mut selected) = SELECTED_SESSION.get_or_init(|| Mutex::new(None)).lock() {
        *selected = session;
    }
}

fn session_status(
    session: &GlobalSystemMediaTransportControlsSession,
) -> Option<GlobalSystemMediaTransportControlsSessionPlaybackStatus> {
    session
        .GetPlaybackInfo()
        .and_then(|playback| playback.PlaybackStatus())
        .ok()
}

fn session_metadata(
    session: &GlobalSystemMediaTransportControlsSession,
) -> Option<SessionMetadata> {
    let properties = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
    let read = |text: windows::core::Result<windows::core::HSTRING>| {
        text.map(|text| text.to_string_lossy()).unwrap_or_default()
    };
    Some(SessionMetadata {
        title: read(properties.Title()),
        artist: read(properties.Artist()),
        album: read(properties.AlbumTitle()),
    })
}

fn session_is_game(session: &GlobalSystemMediaTransportControlsSession) -> bool {
    let source_app = session
        .SourceAppUserModelId()
        .map(|id| id.to_string_lossy())
        .unwrap_or_default();
    session_metadata(session).is_some_and(|metadata| is_game_session(&source_app, &metadata))
}

fn is_game_session(app_id: &str, metadata: &SessionMetadata) -> bool {
    let title = metadata.title.trim().to_lowercase();
    if title.is_empty() || !metadata.artist.trim().is_empty() || !metadata.album.trim().is_empty() {
        return false;
    }
    let app_id = app_id.trim().to_lowercase();
    let file_name = app_id.rsplit(['\\', '/']).next().unwrap_or(&app_id);
    let stem = file_name.strip_suffix(".exe").unwrap_or(file_name);
    stem == title.as_str()
        || app_id
            .split(|character: char| !character.is_alphanumeric())
            .filter(|part| *part != "exe" && *part != "app")
            .any(|part| part == title.as_str())
}

/// Matches the app ID WMTC reports for the common browsers. Only a tie-breaker
/// now: a browser that is playing is followed like any other player.
// ponytail: substring list; Firefox installs report a path hash, so only its
// default install is known. Extend the list for other browsers as they surface.
fn is_browser_app(app_id: &str) -> bool {
    let app_id = app_id.to_ascii_lowercase();
    [
        "chrome",
        "chromium",
        "msedge",
        "microsoftedge",
        "firefox",
        "308046b0af4a39cb",
        "brave",
        "opera",
        "vivaldi",
        "zen",
        "librewolf",
    ]
    .iter()
    .any(|browser| app_id.contains(browser))
}

fn timespan_to_ms(value: windows::Foundation::TimeSpan) -> u64 {
    if value.duration <= 0 {
        return 0;
    }
    (value.duration / 10_000) as u64
}

fn windows_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
        .saturating_add(WINDOWS_EPOCH_OFFSET_MS)
}

fn current_timeline_position(
    position_ms: u64,
    last_updated_ticks: i64,
    now_ms: u64,
    playback_rate: f64,
    is_playing: bool,
) -> u64 {
    if !is_playing || last_updated_ticks <= 0 || !playback_rate.is_finite() || playback_rate <= 0.0
    {
        return position_ms;
    }

    let last_updated_ms = last_updated_ticks as u64 / 10_000;
    let elapsed_ms = now_ms.saturating_sub(last_updated_ms);
    let position_ms =
        position_ms.saturating_add((elapsed_ms as f64 * playback_rate).round() as u64);

    // A number of WMTC providers publish stale EndTime values during
    // playback. The caller still receives that duration as metadata, but
    // the live clock must remain monotonic instead of freezing at it.
    position_ms
}

#[cfg(test)]
mod tests {
    use super::{
        Activity, Candidate, PlayHistory, SessionMetadata, current_timeline_position,
        is_browser_app, is_game_session, pick_session,
    };

    const IDLE: Candidate = Candidate {
        playing: false,
        alive: true,
        has_media: true,
        browser: false,
        selected: false,
        current: false,
        started: 0,
    };

    fn playing(started: u64) -> Candidate {
        Candidate {
            playing: true,
            started,
            ..IDLE
        }
    }

    fn browser(candidate: Candidate) -> Candidate {
        Candidate {
            browser: true,
            ..candidate
        }
    }

    fn followed(candidate: Candidate) -> Candidate {
        Candidate {
            selected: true,
            ..candidate
        }
    }

    #[test]
    fn a_playing_browser_beats_a_paused_desktop_player() {
        // YouTube Music or Spotify on the web, while the desktop player sits paused.
        let sessions = [followed(IDLE), browser(playing(0))];
        assert_eq!(pick_session(&sessions), Some(1));
    }

    #[test]
    fn a_playing_desktop_player_beats_a_followed_browser() {
        // The browser was picked first at login and is now just sitting there.
        let sessions = [followed(browser(IDLE)), playing(0)];
        assert_eq!(pick_session(&sessions), Some(1));
    }

    #[test]
    fn the_player_that_started_last_wins() {
        let sessions = [followed(playing(1)), browser(playing(2)), playing(3)];
        assert_eq!(pick_session(&sessions), Some(2));
        // Pausing the newest hands the overlay straight back to the one still going.
        let sessions = [followed(playing(1)), browser(playing(2)), IDLE];
        assert_eq!(pick_session(&sessions), Some(1));
    }

    #[test]
    fn players_already_going_at_launch_keep_the_followed_one() {
        let sessions = [browser(playing(0)), followed(playing(0)), playing(0)];
        assert_eq!(pick_session(&sessions), Some(1));
    }

    #[test]
    fn players_going_at_launch_prefer_windows_current_then_a_desktop_app() {
        let current = Candidate {
            current: true,
            ..browser(playing(0))
        };
        assert_eq!(pick_session(&[playing(0), current]), Some(1));
        assert_eq!(pick_session(&[browser(playing(0)), playing(0)]), Some(1));
        assert_eq!(pick_session(&[playing(0), playing(0)]), Some(0));
    }

    #[test]
    fn nothing_playing_keeps_the_followed_session_for_its_lyrics() {
        let sessions = [browser(IDLE), followed(IDLE), IDLE];
        assert_eq!(pick_session(&sessions), Some(1));
        // A session appearing paused, even a newer one, does not take over.
        let newcomer = Candidate { started: 9, ..IDLE };
        assert_eq!(pick_session(&[followed(browser(IDLE)), newcomer]), Some(0));
    }

    #[test]
    fn nothing_playing_and_nothing_followed_prefers_what_played_last() {
        let sessions = [
            Candidate { started: 2, ..IDLE },
            Candidate { started: 5, ..IDLE },
        ];
        assert_eq!(pick_session(&sessions), Some(1));
    }

    #[test]
    fn a_session_without_metadata_gives_way_to_one_with() {
        let empty = Candidate {
            has_media: false,
            ..followed(IDLE)
        };
        assert_eq!(pick_session(&[empty, IDLE]), Some(1));
        let empty_but_playing = Candidate {
            has_media: false,
            ..playing(4)
        };
        assert_eq!(pick_session(&[empty_but_playing, IDLE]), Some(1));
        // With nothing better it is still followed rather than dropped.
        assert_eq!(pick_session(&[empty]), Some(0));
    }

    #[test]
    fn a_closed_session_gives_way_to_a_paused_one() {
        let closed = Candidate {
            alive: false,
            ..followed(IDLE)
        };
        assert_eq!(pick_session(&[closed, IDLE]), Some(1));
    }

    #[test]
    fn no_sessions_selects_nothing() {
        assert_eq!(pick_session(&[]), None);
    }

    #[test]
    fn remembers_which_session_began_playing_last() {
        let mut history = PlayHistory::new();
        // Both already going when the overlay opens: neither has a known start.
        assert_eq!(
            history.observe(&[("browser", Activity::Playing), ("app", Activity::Playing)]),
            [0, 0]
        );
        // The app pauses and resumes, so it now started after the browser.
        history.observe(&[("browser", Activity::Playing), ("app", Activity::Idle)]);
        assert_eq!(
            history.observe(&[("browser", Activity::Playing), ("app", Activity::Playing)]),
            [0, 1]
        );
        // Staying in the same state never reorders anything.
        assert_eq!(
            history.observe(&[("browser", Activity::Playing), ("app", Activity::Playing)]),
            [0, 1]
        );
    }

    #[test]
    fn a_session_met_already_playing_after_launch_counts_as_just_started() {
        let mut history = PlayHistory::new();
        history.observe(&[("app", Activity::Playing)]);
        assert_eq!(
            history.observe(&[("app", Activity::Playing), ("web", Activity::Playing)]),
            [0, 1]
        );
        // Met paused, it has not started.
        assert_eq!(
            history.observe(&[
                ("app", Activity::Playing),
                ("web", Activity::Playing),
                ("other", Activity::Idle)
            ]),
            [0, 1, 0]
        );
    }

    #[test]
    fn buffering_between_tracks_does_not_count_as_a_new_start() {
        let mut history = PlayHistory::new();
        history.observe(&[("music", Activity::Playing), ("video", Activity::Idle)]);
        history.observe(&[("music", Activity::Playing), ("video", Activity::Playing)]);
        // The music player moves to its next track while the video keeps going.
        history.observe(&[
            ("music", Activity::Transitional),
            ("video", Activity::Playing),
        ]);
        assert_eq!(
            history.observe(&[("music", Activity::Playing), ("video", Activity::Playing)]),
            [0, 1]
        );
    }

    #[test]
    fn forgets_sessions_that_went_away() {
        let mut history = PlayHistory::new();
        history.observe(&[("a", Activity::Idle)]);
        history.observe(&[("a", Activity::Playing)]);
        history.observe(&[]);
        // The same player coming back is a new session with a fresh start.
        assert_eq!(history.observe(&[("a", Activity::Playing)]), [2]);
    }

    #[test]
    fn recognises_browsers_but_not_music_apps() {
        for browser in [
            "Chrome",
            "MSEdge",
            "firefox.exe",
            "308046B0AF4A39CB",
            "Brave",
        ] {
            assert!(is_browser_app(browser), "{browser}");
        }
        for music in [
            "Spotify.exe",
            "AppleInc.AppleMusicWin_nzyj5cx40ttqa!App",
            "Cider",
        ] {
            assert!(!is_browser_app(music), "{music}");
        }
    }

    #[test]
    fn recognises_game_sessions_that_only_name_themselves() {
        let game = SessionMetadata {
            title: "Geoplanetical".to_string(),
            artist: String::new(),
            album: String::new(),
        };
        for app_id in [
            "Geoplanetical.exe",
            "geoplanetical.exe",
            r"C:\Program Files (x86)\Steam\steamapps\common\Geoplanetical\Geoplanetical.exe",
            "PolytaleGames.Geoplanetical_940230!App",
        ] {
            assert!(is_game_session(app_id, &game), "{app_id}");
        }
        let artist = SessionMetadata {
            title: "Geoplanetical".to_string(),
            artist: "Polytale Games".to_string(),
            album: String::new(),
        };
        assert!(!is_game_session("Geoplanetical.exe", &artist));
        let track = SessionMetadata {
            title: "The Christmas Song".to_string(),
            artist: String::new(),
            album: String::new(),
        };
        assert!(!is_game_session("Geoplanetical.exe", &track));
        let named_player = SessionMetadata {
            title: "The Christmas Song".to_string(),
            artist: "jschlatt".to_string(),
            album: "MAYHEM".to_string(),
        };
        assert!(!is_game_session("com.limusic.desktop", &named_player));
    }

    #[test]
    fn advances_the_position_while_playing() {
        assert_eq!(
            current_timeline_position(60_000, 1_000_000_000, 102_500, 1.0, true),
            62_500
        );
    }

    #[test]
    fn keeps_the_reported_position_while_paused() {
        assert_eq!(
            current_timeline_position(60_000, 1_000_000_000, 102_500, 1.0, false),
            60_000
        );
    }

    #[test]
    fn keeps_advancing_past_a_stale_track_duration() {
        assert_eq!(
            current_timeline_position(179_000, 1_000_000_000, 105_000, 1.0, true),
            184_000
        );
    }

    #[test]
    fn keeps_the_reported_position_for_invalid_timeline_metadata() {
        assert_eq!(
            current_timeline_position(60_000, 0, 102_500, 1.0, true),
            60_000
        );
        assert_eq!(
            current_timeline_position(60_000, 1_000_000_000, 102_500, f64::NAN, true,),
            60_000
        );
    }
}
