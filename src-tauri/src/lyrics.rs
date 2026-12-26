use crate::LATEST_LYRICS_REQUEST;
use crate::ttml::{self, Line, LineText, Lyrics, Segment, joined_segments};
use reqwest::Url;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsResult {
    track_name: String,
    artist_name: String,
    album_name: String,
    duration: Option<u64>,
    word_timed: bool,
    source: &'static str,
    lines: Vec<Line>,
}

#[derive(Debug, Clone)]
struct Candidate {
    track_name: Option<String>,
    artist_name: Option<String>,
    album_name: Option<String>,
    duration: Option<f64>,
}

static HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

const LRC_RED_TIMEOUT: Duration = Duration::from_secs(12);
const LRCLIB_TIMEOUT: Duration = Duration::from_secs(6);
const UNISON_TIMEOUT: Duration = Duration::from_secs(8);
const FOLLOW_UP_MARGIN: Duration = Duration::from_millis(100);
const DASHES: [&str; 3] = [" - ", " \u{2013} ", " \u{2014} "];

type Lookup = Result<Option<LyricsResult>, String>;

async fn within_deadline(
    provider: &str,
    deadline: Duration,
    lookup: impl Future<Output = Lookup>,
) -> Lookup {
    tokio::time::timeout(deadline, lookup)
        .await
        .unwrap_or_else(|_| Err(provider_error(provider, "timed out")))
}

async fn first_found<K: Clone, T, Fetch: Future<Output = Result<Option<T>, String>>>(
    candidates: Vec<(Candidate, K)>,
    mut fetch: impl FnMut(K) -> Fetch,
) -> Result<Option<(Candidate, K, T)>, String> {
    let mut failure = None;
    for (candidate, key) in candidates {
        match fetch(key.clone()).await {
            Ok(Some(found)) => return Ok(Some((candidate, key, found))),
            Ok(None) => {}
            Err(error) => failure = Some(error),
        }
    }
    failure.map_or(Ok(None), Err)
}

pub async fn fetch_lyrics(
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
    request_id: u64,
) -> Lookup {
    let client = http_client()?;
    let mut lookup = std::pin::pin!(async {
        let found = within_deadline(
            "lrc.red",
            LRC_RED_TIMEOUT,
            fetch_lrc_red(client, title, artist, duration_ms),
        )
        .await;
        let lrclib = || {
            within_deadline(
                "LRCLIB",
                LRCLIB_TIMEOUT,
                fetch_lrclib(client, title, artist, duration_ms),
            )
        };
        let unison = || {
            within_deadline(
                "Unison",
                UNISON_TIMEOUT,
                fetch_unison(client, title, artist, duration_ms),
            )
        };
        match found {
            Ok(None) => {
                let (unison, lrclib) = tokio::join!(unison(), lrclib());
                pick_alternative(unison, lrclib, title, artist)
            }
            Ok(Some(lyrics)) if !confirms_song(&lyrics, title, artist) => {
                let mut unison_result = None;
                let mut unison = std::pin::pin!(unison());
                let mut lrclib = std::pin::pin!(lrclib());
                let lrclib_result = loop {
                    tokio::select! {
                        result = &mut lrclib => break result,
                        result = &mut unison, if unison_result.is_none() => {
                            unison_result = Some(result);
                        }
                    }
                };
                if lrclib_confirms(&lyrics, &lrclib_result, title, artist, duration_ms) {
                    println!("[latency] lrc.red confirmed by LRCLIB");
                    return Ok(Some(lyrics));
                }
                let unison_result = match unison_result {
                    Some(result) => result,
                    None => (&mut unison).await,
                };
                let (unison, lrclib) = (unison_result, lrclib_result);
                let (unison, lrclib) = (unison.ok().flatten(), lrclib.ok().flatten());
                let other = match better_recording(
                    &lyrics,
                    unison.as_ref(),
                    lrclib.as_ref(),
                    title,
                    artist,
                ) {
                    Some(Alternative::Unison) => unison,
                    Some(Alternative::Lrclib) => lrclib,
                    None => None,
                };
                Ok(Some(other.unwrap_or(lyrics)))
            }
            found => found,
        }
    });
    loop {
        tokio::select! {
            result = &mut lookup => return result,
            _ = tokio::time::sleep(Duration::from_millis(50)) => {
                if LATEST_LYRICS_REQUEST.load(std::sync::atomic::Ordering::Acquire) != request_id {
                    return Err("lyrics request superseded".to_string());
                }
            }
        }
    }
}

fn confirms_song(lyrics: &LyricsResult, title: &str, artist: &str) -> bool {
    let candidate = Candidate {
        track_name: Some(lyrics.track_name.clone()),
        artist_name: Some(lyrics.artist_name.clone()),
        album_name: None,
        duration: None,
    };
    let mut asked = vec![(title.to_string(), artist.to_string())];
    asked.extend(dash_title_queries(title));
    asked.extend(
        asked
            .clone()
            .into_iter()
            .flat_map(|(title, artist)| {
                [
                    base_title(&title).map(|base| (base, artist.clone())),
                    strip_edit_marker(&title).map(|full| (full, artist.clone())),
                    primary_artist(&artist).map(|primary| (title.clone(), primary.to_string())),
                ]
            })
            .flatten(),
    );
    asked.into_iter().any(|(title, artist)| {
        let artist = normalize(&artist);
        let title = canonical_title(&title, &artist);
        !artist.is_empty()
            && track_title_score(&candidate, &title, &artist) == 4
            && !artist_unverified(&candidate, &artist)
    })
}

fn lrclib_confirms(
    red: &LyricsResult,
    lrclib: &Lookup,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> bool {
    let Ok(Some(other)) = lrclib else {
        return false;
    };
    red.word_timed
        && confirms_song(other, title, artist)
        && !lyrics_differ(red, other)
        && same_recording_length(red, duration_ms)
        && same_recording_length(other, duration_ms)
}

fn lyrics_text(lyrics: &LyricsResult) -> String {
    lyrics
        .lines
        .iter()
        .map(|line| joined_segments(&line.text))
        .collect::<Vec<_>>()
        .join("\n")
}

fn text_overlap(left: &str, right: &str) -> f64 {
    fn pairs(text: &str) -> HashSet<(char, char)> {
        let chars = normalize(text).chars().collect::<Vec<_>>();
        chars.windows(2).map(|pair| (pair[0], pair[1])).collect()
    }
    let (left, right) = (pairs(left), pairs(right));
    let union = left.union(&right).count();
    if union == 0 {
        return 0.0;
    }
    left.intersection(&right).count() as f64 / union as f64
}

const SAME_SONG_OVERLAP: f64 = 0.25;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Alternative {
    Unison,
    Lrclib,
}

fn better_alternative(
    unison: Option<&LyricsResult>,
    lrclib: Option<&LyricsResult>,
    title: &str,
    artist: &str,
) -> Option<Alternative> {
    match (unison, lrclib) {
        (Some(unison), Some(lrclib))
            if confirms_song(lrclib, title, artist) && lyrics_differ(unison, lrclib) =>
        {
            Some(Alternative::Lrclib)
        }
        (Some(_), _) => Some(Alternative::Unison),
        (None, Some(_)) => Some(Alternative::Lrclib),
        (None, None) => None,
    }
}

fn pick_alternative(unison: Lookup, lrclib: Lookup, title: &str, artist: &str) -> Lookup {
    let (found_unison, found_lrclib) = (
        unison.as_ref().ok().cloned().flatten(),
        lrclib.as_ref().ok().cloned().flatten(),
    );
    match better_alternative(found_unison.as_ref(), found_lrclib.as_ref(), title, artist) {
        Some(Alternative::Unison) => Ok(found_unison),
        Some(Alternative::Lrclib) => Ok(found_lrclib),
        None => unison.and(lrclib),
    }
}

fn lyrics_differ(left: &LyricsResult, right: &LyricsResult) -> bool {
    let (left, right) = (lyrics_text(left), lyrics_text(right));
    has_non_latin_letters(&left) != has_non_latin_letters(&right)
        || text_overlap(&left, &right) < SAME_SONG_OVERLAP
}

fn better_recording(
    lrc_red: &LyricsResult,
    unison: Option<&LyricsResult>,
    lrclib: Option<&LyricsResult>,
    title: &str,
    artist: &str,
) -> Option<Alternative> {
    match better_alternative(unison, lrclib, title, artist) {
        Some(Alternative::Unison)
            if unison.is_some_and(|other| unison_beats(lrc_red, other, artist)) =>
        {
            Some(Alternative::Unison)
        }
        Some(Alternative::Lrclib)
            if lrclib.is_some_and(|other| lrclib_beats(lrc_red, other, title, artist)) =>
        {
            Some(Alternative::Lrclib)
        }
        _ => None,
    }
}

fn lrclib_beats(lrc_red: &LyricsResult, lrclib: &LyricsResult, title: &str, artist: &str) -> bool {
    confirms_song(lrclib, title, artist) && lyrics_differ(lrc_red, lrclib)
}

fn unison_beats(lrc_red: &LyricsResult, unison: &LyricsResult, artist: &str) -> bool {
    let candidate = Candidate {
        track_name: Some(unison.track_name.clone()),
        artist_name: Some(unison.artist_name.clone()),
        album_name: Some(unison.album_name.clone()),
        duration: None,
    };
    !artist_unverified(&candidate, &normalize(&clean_artist(artist)))
        && lyrics_differ(lrc_red, unison)
}

fn http_client() -> Result<&'static reqwest::Client, String> {
    HTTP_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(concat!(
                    "MusicCompanion/",
                    env!("CARGO_PKG_VERSION"),
                    " (https://github.com/JustMarkDev/Music-Companion)"
                ))
                .connect_timeout(std::time::Duration::from_secs(8))
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn unaccented(char: char) -> char {
    match char {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'ĉ' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
        'ĝ' | 'ğ' => 'g',
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' => 'i',
        'ĺ' | 'ľ' | 'ł' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => 'o',
        'ŕ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' => 's',
        'ţ' | 'ť' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => 'u',
        'ý' | 'ÿ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

fn composed_kana(plain: char, mark: char) -> Option<char> {
    const VOICEABLE: [u32; 20] = [
        0x304B, 0x304D, 0x304F, 0x3051, 0x3053, 0x3055, 0x3057, 0x3059, 0x305B, 0x305D, 0x305F,
        0x3061, 0x3064, 0x3066, 0x3068, 0x306F, 0x3072, 0x3075, 0x3078, 0x307B,
    ];
    const HA_ROW: [u32; 5] = [0x306F, 0x3072, 0x3075, 0x3078, 0x307B];
    let code = plain as u32;
    let katakana = (0x30A1..=0x30F6).contains(&code);
    let base = if katakana { code - 0x60 } else { code };
    let composed = match mark {
        '\u{3099}' if base == 0x3046 => 0x3094,
        '\u{3099}' if VOICEABLE.contains(&base) => base + 1,
        '\u{309A}' if HA_ROW.contains(&base) => base + 2,
        _ => return None,
    };
    char::from_u32(if katakana { composed + 0x60 } else { composed })
}

fn clean_tag(value: &str) -> String {
    compose_kana(
        &value
            .chars()
            .map(|char| match char {
                '\u{3000}' => ' ',
                '\u{FF01}'..='\u{FF5E}' => {
                    char::from_u32(char as u32 - 0xFF01 + 0x21).unwrap_or(char)
                }
                other => other,
            })
            .collect::<String>(),
    )
}

fn clean_artist(value: &str) -> String {
    let artist = clean_tag(value);
    artist
        .strip_suffix(" - Topic")
        .map_or(artist.clone(), |name| name.trim().to_string())
}

fn compose_kana(value: &str) -> String {
    let mut composed = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(char) = chars.next() {
        let char = match chars.peek().copied() {
            Some(mark @ ('\u{3099}' | '\u{309A}')) => match composed_kana(char, mark) {
                Some(joined) => {
                    chars.next();
                    joined
                }
                None => char,
            },
            _ => char,
        };
        composed.push(char);
    }
    composed
}

fn normalize(value: &str) -> String {
    clean_tag(value)
        .chars()
        .flat_map(|char| char.to_lowercase().map(unaccented))
        .collect::<String>()
        .chars()
        .filter(|char| char.is_alphanumeric() || char.is_whitespace())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn canonical_title(value: &str, normalized_artist: &str) -> String {
    let normalized_title = normalize(value);
    if normalized_artist.is_empty() {
        return normalized_title;
    }

    normalized_title
        .strip_prefix(normalized_artist)
        .and_then(|title| title.strip_prefix(' '))
        .or_else(|| {
            normalized_title
                .strip_suffix(normalized_artist)
                .and_then(|title| title.strip_suffix(' '))
        })
        .unwrap_or(&normalized_title)
        .to_string()
}

fn same_words(left: &str, right: &str) -> bool {
    fn sorted(value: &str) -> Vec<&str> {
        let mut words = value.split_whitespace().collect::<Vec<_>>();
        words.sort_unstable();
        words
    }
    sorted(left) == sorted(right)
}

fn score(value: Option<&str>, expected: &str) -> u8 {
    if expected.is_empty() {
        return 0;
    }

    let Some(value) = value else {
        return 0;
    };

    let value = normalize(value);
    if value.is_empty() {
        return 0;
    }
    if value == expected || same_words(&value, expected) {
        4
    } else if value.contains(expected)
        || expected.contains(&value)
        || has_words_in_order(&value, expected)
    {
        2
    } else {
        0
    }
}

fn has_words_in_order(value: &str, expected: &str) -> bool {
    let wanted = expected.split_whitespace().collect::<Vec<_>>();
    let mut words = value.split_whitespace();
    let found = wanted
        .iter()
        .all(|wanted| words.by_ref().any(|word| word == *wanted));
    found && wanted.len() >= 3 && value.split_whitespace().count() <= wanted.len() + 2
}

fn duration_difference_ms(candidate_seconds: Option<f64>, expected_ms: Option<u64>) -> u64 {
    let Some(expected_ms) = expected_ms else {
        return 0;
    };
    let Some(candidate_seconds) = candidate_seconds.filter(|value| value.is_finite()) else {
        return u64::MAX;
    };

    let candidate_ms = (candidate_seconds.max(0.0) * 1_000.0).round() as u64;
    candidate_ms.abs_diff(expected_ms)
}

const CROSS_SCRIPT_TOLERANCE_MS: u64 = 300;

fn duration_matches(candidate_seconds: Option<f64>, expected_ms: Option<u64>) -> bool {
    const DURATION_TOLERANCE_MS: u64 = 3_000;

    expected_ms.is_none()
        || duration_difference_ms(candidate_seconds, expected_ms) <= DURATION_TOLERANCE_MS
}

const LRCLIB_CONFIRM_TOLERANCE_MS: u64 = 1_000;

fn same_recording_length(lyrics: &LyricsResult, duration_ms: Option<u64>) -> bool {
    match (lyrics.duration, duration_ms) {
        (Some(seconds), Some(playing_ms)) => {
            seconds.saturating_mul(1_000).abs_diff(playing_ms) <= LRCLIB_CONFIRM_TOLERANCE_MS
        }
        _ => false,
    }
}

fn without_feature_credit(title: &str) -> Option<String> {
    strip_trailing_label(title, |label| {
        matches!(
            normalize(label).split_whitespace().next(),
            Some("feat" | "ft" | "featuring")
        )
    })
}

fn track_title_score(candidate: &Candidate, normalized_title: &str, normalized_artist: &str) -> u8 {
    let score_of = |title: &str| {
        score(
            Some(&canonical_title(title, normalized_artist)),
            normalized_title,
        )
    };
    candidate
        .track_name
        .as_deref()
        .map(|title| {
            let credited = without_feature_credit(title).map_or(0, |plain| score_of(&plain));
            let released = base_title(title).map_or(0, |base| score_of(&base));
            score_of(title).max(credited).max(released)
        })
        .unwrap_or_default()
}

fn single_name(album: &str) -> Option<&str> {
    const SUFFIX: &str = " - single";
    let album = album.trim_end();
    let name = album.get(..album.len().checked_sub(SUFFIX.len())?)?;
    album
        .get(name.len()..)
        .filter(|suffix| suffix.eq_ignore_ascii_case(SUFFIX))
        .map(|_| name.trim_end())
}

fn without_credit(normalized_title: &str) -> String {
    let words = normalized_title.split_whitespace().collect::<Vec<_>>();
    let end = words
        .iter()
        .skip(1)
        .position(|word| matches!(*word, "feat" | "ft" | "featuring"))
        .map_or(words.len(), |index| index + 1);
    words[..end].join(" ")
}

fn single_title_score(candidate: &Candidate, normalized_title: &str) -> u8 {
    let (Some(track), Some(single)) = (
        candidate.track_name.as_deref(),
        candidate.album_name.as_deref().and_then(single_name),
    ) else {
        return 0;
    };
    let single = without_credit(&normalize(single));
    let normalized_track = normalize(track);
    let has_credit = |normalized: &str| without_credit(normalized) != normalized;
    let bare_track = base_title(track).unwrap_or_else(|| track.to_string());
    let names_the_song = single.split_whitespace().all(|word| {
        normalized_track
            .split_whitespace()
            .any(|other| other == word)
    });
    let is_the_song = !single.is_empty()
        && single == without_credit(normalized_title)
        && names_the_song
        && strip_trailing_label(&bare_track, |_| true).is_none()
        && (has_credit(&normalized_track) || !has_credit(normalized_title));
    if is_the_song { 2 } else { 0 }
}

fn metadata_scores(
    candidate: &Candidate,
    normalized_title: &str,
    normalized_artist: &str,
) -> (u8, u8) {
    let title_score = match candidate
        .track_name
        .as_deref()
        .filter(|name| !name.is_empty())
    {
        Some(_) => track_title_score(candidate, normalized_title, normalized_artist)
            .max(single_title_score(candidate, normalized_title)),
        None => score(candidate.album_name.as_deref(), normalized_title),
    };
    let other_script = title_score == 4
        && !normalized_artist.is_empty()
        && candidate.artist_name.as_deref().is_some_and(|credit| {
            has_non_latin_letters(credit) != has_non_latin_letters(normalized_artist)
        });
    let artist_score =
        named_artist_score(candidate, normalized_artist).max(if other_script { 2 } else { 0 });
    (title_score, artist_score)
}

fn named_artist_score(candidate: &Candidate, normalized_artist: &str) -> u8 {
    [
        score(candidate.artist_name.as_deref(), normalized_artist),
        score(candidate.track_name.as_deref(), normalized_artist),
        score(candidate.album_name.as_deref(), normalized_artist),
    ]
    .into_iter()
    .max()
    .unwrap_or_default()
}

fn ranking_key(
    candidate: &Candidate,
    normalized_title: &str,
    normalized_artist: &str,
    duration_ms: Option<u64>,
) -> (std::cmp::Reverse<bool>, std::cmp::Reverse<(u8, u8)>, u64) {
    let (title_score, artist_score) =
        metadata_scores(candidate, normalized_title, normalized_artist);
    let metadata_matches = title_score > 0 && artist_score > 0;

    (
        std::cmp::Reverse(metadata_matches),
        std::cmp::Reverse((title_score, artist_score)),
        duration_difference_ms(candidate.duration, duration_ms),
    )
}

fn is_latin_letter(char: char) -> bool {
    char.is_ascii_alphabetic() || matches!(char, '\u{C0}'..='\u{24F}' | '\u{1E00}'..='\u{1EFF}')
}

fn has_non_latin_letters(value: &str) -> bool {
    value
        .chars()
        .any(|char| char.is_alphabetic() && !is_latin_letter(char))
}

fn titles_differ_in_script(candidate_title: Option<&str>, playing_title: &str) -> bool {
    fn base(title: &str) -> String {
        base_title(title).unwrap_or_else(|| title.to_string())
    }
    fn non_latin(title: &str) -> bool {
        has_non_latin_letters(&base(title))
    }
    fn mixed(title: &str) -> bool {
        let base = base(title);
        has_non_latin_letters(&base) && base.chars().any(is_latin_letter)
    }
    candidate_title
        .is_some_and(|title| !mixed(title) && non_latin(title) != non_latin(playing_title))
}

fn is_same_song(
    candidate: &Candidate,
    title: &str,
    normalized_title: &str,
    normalized_artist: &str,
    anchored: bool,
    loose_title: bool,
) -> bool {
    let (title_score, artist_score) =
        metadata_scores(candidate, normalized_title, normalized_artist);
    (title_score == 4 && !artist_conflicts(candidate, normalized_artist))
        || (loose_title && title_score > 0 && artist_score > 0)
        || (anchored
            && credits_artist(candidate, normalized_artist)
            && titles_differ_in_script(candidate.track_name.as_deref(), title))
}

#[derive(PartialEq)]
enum Script {
    Latin,
    Other,
    Mixed,
}

fn script_of(name: &str) -> Script {
    match (
        name.chars().any(is_latin_letter),
        has_non_latin_letters(name),
    ) {
        (true, true) => Script::Mixed,
        (false, true) => Script::Other,
        _ => Script::Latin,
    }
}

fn artist_conflicts(candidate: &Candidate, normalized_artist: &str) -> bool {
    let Some(credit) = candidate
        .artist_name
        .as_deref()
        .filter(|credit| !normalize(credit).is_empty())
    else {
        return false;
    };
    if normalized_artist.is_empty() {
        return false;
    }
    if named_artist_score(candidate, normalized_artist) > 0 {
        return false;
    }
    let (credit_script, artist_script) = (script_of(credit), script_of(normalized_artist));
    match (credit_script, artist_script) {
        (Script::Latin, Script::Latin) | (Script::Other, Script::Other) => true,
        (Script::Mixed, Script::Latin | Script::Mixed) | (Script::Latin, Script::Mixed) => {
            let (credit, artist) = (normalize(credit), normalized_artist);
            let (credit_words, artist_words) = (latin_words(&credit), latin_words(artist));
            let shares = |words: &[String], other: &str| words.iter().any(|w| other.contains(w));
            !(shares(&credit_words, artist) || shares(&artist_words, &credit))
                && !(credit_words.is_empty() && artist_words.is_empty())
        }
        _ => false,
    }
}

fn latin_words(name: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut run = String::new();
    for char in name.chars().chain(std::iter::once(' ')) {
        if is_latin_letter(char) {
            run.push(char);
        } else {
            if run.chars().count() >= 3 {
                words.push(std::mem::take(&mut run));
            }
            run.clear();
        }
    }
    words
}

fn credits_artist(candidate: &Candidate, normalized_artist: &str) -> bool {
    const SEPARATORS: [&str; 10] = [
        ",",
        ";",
        "&",
        "/",
        "\u{d7}",
        "+",
        " x ",
        " feat. ",
        " feat ",
        " featuring ",
    ];
    fn names(value: &str) -> Vec<String> {
        let mut parts = vec![value.to_lowercase()];
        for separator in SEPARATORS {
            parts = parts
                .iter()
                .flat_map(|part| {
                    part.split(separator)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .collect();
        }
        parts
            .iter()
            .map(|part| normalize(part))
            .filter(|part| !part.is_empty())
            .collect()
    }
    let Some(credit) = candidate.artist_name.as_deref() else {
        return false;
    };
    let wanted = names(normalized_artist);
    !normalized_artist.is_empty()
        && (normalize(credit) == normalized_artist
            || names(credit).iter().any(|name| wanted.contains(name)))
}

fn rank_matches<T>(
    mut hits: Vec<(Candidate, T)>,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Vec<(Candidate, T)> {
    let normalized_artist = normalize(artist);
    let normalized_title = canonical_title(title, &normalized_artist);
    let listed_by_title = hits.iter().any(|(candidate, _)| {
        (track_title_score(candidate, &normalized_title, &normalized_artist) == 4
            || single_title_score(candidate, &normalized_title) > 0)
            && metadata_scores(candidate, &normalized_title, &normalized_artist).1 > 0
    });
    hits.retain(|(candidate, _)| {
        duration_matches(candidate.duration, duration_ms)
            && is_same_song(
                candidate,
                title,
                &normalized_title,
                &normalized_artist,
                duration_ms.is_some()
                    && !listed_by_title
                    && duration_difference_ms(candidate.duration, duration_ms)
                        <= CROSS_SCRIPT_TOLERANCE_MS,
                true,
            )
    });
    drop_ambiguous(&mut hits, |(candidate, _)| candidate, &normalized_artist);
    hits.sort_by_key(|(candidate, _)| {
        ranking_key(
            candidate,
            &normalized_title,
            &normalized_artist,
            duration_ms,
        )
    });
    hits
}

fn artist_unverified(candidate: &Candidate, normalized_artist: &str) -> bool {
    !normalized_artist.is_empty()
        && named_artist_score(candidate, normalized_artist) == 0
        && !credits_artist(candidate, normalized_artist)
}

fn edit_distance(left: &str, right: &str) -> usize {
    let right = right.chars().collect::<Vec<_>>();
    let mut row = (0..=right.len()).collect::<Vec<_>>();
    for (i, l) in left.chars().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, r) in right.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = (diagonal + usize::from(l != *r))
                .min(row[j] + 1)
                .min(above + 1);
            diagonal = above;
        }
    }
    row[right.len()]
}

fn drop_ambiguous<T>(
    hits: &mut Vec<T>,
    candidate: impl Fn(&T) -> &Candidate,
    normalized_artist: &str,
) {
    let credit = |hit: &T| {
        let name = normalize(candidate(hit).artist_name.as_deref().unwrap_or_default());
        name.strip_prefix("the ")
            .map(str::to_string)
            .unwrap_or(name)
    };
    let mut groups: Vec<(String, usize)> = Vec::new();
    for hit in hits
        .iter()
        .filter(|hit| artist_unverified(candidate(hit), normalized_artist))
    {
        let name = credit(hit);
        match groups
            .iter_mut()
            .find(|(known, _)| edit_distance(known, &name) <= name.chars().count().max(8) / 8)
        {
            Some((_, count)) => *count += 1,
            None => groups.push((name, 1)),
        }
    }
    if groups.len() < 2 {
        return;
    }
    groups.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    let others = groups[1..].iter().map(|(_, count)| count).sum::<usize>();
    let dominant = (groups[0].1 >= 2 && groups[0].1 >= 3 * others).then(|| groups[0].0.clone());
    hits.retain(|hit| {
        !artist_unverified(candidate(hit), normalized_artist)
            || dominant.as_deref().is_some_and(|name| {
                edit_distance(name, &credit(hit)) <= name.chars().count().max(8) / 8
            })
    });
}

fn rank_edit_matches<T>(
    hits: Vec<(Candidate, T)>,
    title: &str,
    artist: &str,
    edit_ms: u64,
) -> Vec<(Candidate, T)> {
    let normalized_artist = normalize(artist);
    let normalized_title = canonical_title(title, &normalized_artist);
    let mut hits = hits
        .into_iter()
        .enumerate()
        .filter(|(index, (candidate, _))| {
            Length::AtLeast(edit_ms).admits(candidate.duration)
                && !artist_unverified(candidate, &normalized_artist)
                && is_same_song(
                    candidate,
                    title,
                    &normalized_title,
                    &normalized_artist,
                    *index == 0,
                    false,
                )
        })
        .map(|(_, hit)| hit)
        .collect::<Vec<_>>();
    hits.sort_by_key(|(candidate, _)| {
        ranking_key(
            candidate,
            &normalized_title,
            &normalized_artist,
            Some(edit_ms),
        )
    });
    hits
}

fn strip_edit_marker(title: &str) -> Option<String> {
    strip_trailing_label(title, |label| {
        let label = normalize(label);
        [
            "tv size",
            "tv ver",
            "tv edit",
            "tv cut",
            "short ver",
            "short size",
            "short edit",
            "short cut",
            "anime size",
            "anime ver",
            "anime edit",
        ]
        .iter()
        .any(|marker| label.contains(marker))
    })
}

fn strip_trailing_label(title: &str, is_label: impl Fn(&str) -> bool) -> Option<String> {
    let title = title.trim_end();
    let grouped = title
        .chars()
        .last()
        .and_then(|closing| match closing {
            ')' => title.rfind('('),
            ']' => title.rfind('['),
            '>' => title.rfind('<'),
            _ => None,
        })
        .filter(|open| is_label(&title[open + 1..title.len() - 1]))
        .map(|open| title[..open].trim_end());
    let dashed = DASHES
        .iter()
        .filter_map(|dash| title.rsplit_once(dash))
        .filter(|(_, label)| is_label(label))
        .max_by_key(|(rest, _)| rest.len())
        .map(|(rest, _)| rest.trim_end());
    grouped
        .or(dashed)
        .filter(|stripped| !stripped.is_empty())
        .map(str::to_string)
}

fn is_release_label(label: &str) -> bool {
    let label = normalize(label);
    let mut words = label.split_whitespace();
    if !label.is_empty()
        && label.split_whitespace().all(|word| {
            matches!(
                word,
                "official"
                    | "music"
                    | "lyric"
                    | "lyrics"
                    | "video"
                    | "audio"
                    | "visualizer"
                    | "mv"
                    | "hd"
                    | "hq"
                    | "4k"
            )
        })
    {
        return true;
    }
    matches!(
        words.next(),
        Some("feat" | "ft" | "featuring" | "with" | "prod" | "from")
    ) || label
        .split_whitespace()
        .any(|word| word.starts_with("remaster") || matches!(word, "mono" | "stereo" | "deluxe"))
        || [
            " original score ",
            " original soundtrack ",
            " original motion picture ",
        ]
        .iter()
        .any(|marker| format!(" {label} ").contains(marker))
        || [" bonus track ", " radio edit "]
            .iter()
            .any(|marker| format!(" {label} ").contains(marker))
        || ["single version", "album version", "explicit", "clean"]
            .iter()
            .any(|marker| label == *marker)
}

fn base_title(title: &str) -> Option<String> {
    let mut base = title.trim().to_string();
    loop {
        let lower = base.to_ascii_lowercase();
        let credit = [" feat. ", " feat ", " ft. ", " ft ", " featuring "]
            .iter()
            .filter_map(|marker| lower.find(marker))
            .min();
        let next = strip_trailing_label(&base, is_release_label)
            .or_else(|| credit.map(|index| base[..index].trim_end().to_string()))
            .filter(|stripped| !stripped.is_empty());
        match next {
            Some(next) => base = next,
            None => break,
        }
    }
    (base != title.trim()).then_some(base)
}

fn dash_title_queries(title: &str) -> Vec<(String, String)> {
    let Some((first, second)) = DASHES
        .iter()
        .filter_map(|dash| title.split_once(dash))
        .min_by_key(|(first, _)| first.len())
    else {
        return Vec::new();
    };
    let (first, second) = (first.trim(), second.trim());
    if first.is_empty() || second.is_empty() {
        return Vec::new();
    }
    vec![
        (second.to_string(), first.to_string()),
        (first.to_string(), second.to_string()),
    ]
}

const RATE_LIMITED_PREFIX: &str = "rate limited: ";

fn provider_error(provider: &str, error: impl std::fmt::Display) -> String {
    format!("{provider}: {error}")
}

fn status_error(provider: &str, status: reqwest::StatusCode) -> String {
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        format!("{RATE_LIMITED_PREFIX}{provider}: {status}")
    } else {
        provider_error(provider, status)
    }
}

fn is_rate_limited(error: &str) -> bool {
    error.starts_with(RATE_LIMITED_PREFIX)
}

fn request_url(provider: &str, base: &str, params: &[(&str, &str)]) -> Result<Url, String> {
    Url::parse_with_params(base, params).map_err(|error| provider_error(provider, error))
}

fn lrc_red_song_url(provider: &str, segments: &[&str]) -> Result<Url, String> {
    let mut url =
        Url::parse("https://lrc.red/s/").map_err(|error| provider_error(provider, error))?;
    url.path_segments_mut()
        .map_err(|()| provider_error(provider, "not a base URL"))?
        .pop_if_empty()
        .extend(segments);
    Ok(url)
}

fn build_result(candidate: Candidate, lyrics: Lyrics, source: &'static str) -> LyricsResult {
    let word_timed = lyrics.is_word_timed();
    LyricsResult {
        track_name: candidate.track_name.unwrap_or_default(),
        artist_name: candidate.artist_name.unwrap_or_default(),
        album_name: candidate.album_name.unwrap_or_default(),
        duration: candidate.duration.map(|value| value.round() as u64),
        word_timed,
        source,
        lines: lyrics.lines,
    }
}

#[derive(Deserialize)]
struct LrcRedMatches {
    #[serde(default)]
    hits: Vec<LrcRedHit>,
}

#[derive(Deserialize)]
struct LrcRedHit {
    isrc: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration: Option<f64>,
}

async fn fetch_lrc_red(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Lookup {
    let deadline = std::time::Instant::now() + LRC_RED_TIMEOUT.saturating_sub(FOLLOW_UP_MARGIN);
    let (title, artist) = (&clean_tag(title), &clean_artist(artist));
    let mut found = search_lrc_red(client, title, artist, duration_ms, deadline).await;
    if matches!(found, Ok(None))
        && let Some(primary) = primary_artist(artist)
    {
        found = search_lrc_red(client, title, primary, duration_ms, deadline).await;
    }
    for (alternate_title, alternate_artist) in fallback_queries(title, artist, duration_ms) {
        if !matches!(found, Ok(None)) {
            break;
        }
        found = search_lrc_red(
            client,
            &alternate_title,
            &alternate_artist,
            duration_ms,
            deadline,
        )
        .await;
    }
    if matches!(found, Ok(None))
        && let (Some(stripped), Some(edit_ms)) = (strip_edit_marker(title), duration_ms)
    {
        found = search_lrc_red_edit(client, &stripped, artist, edit_ms, deadline).await;
    }
    found
}

fn fallback_queries(title: &str, artist: &str, duration_ms: Option<u64>) -> Vec<(String, String)> {
    let mut queries = Vec::new();
    if let Some(base) = base_title(title) {
        queries.push((base, artist.to_string()));
    }
    if duration_ms.is_some() {
        queries.extend(dash_title_queries(title));
    }
    queries
}

fn primary_artist(artist: &str) -> Option<&str> {
    const SEPARATORS: [&str; 10] = [
        " (",
        " & ",
        ", ",
        "; ",
        " feat. ",
        " feat ",
        " ft. ",
        " featuring ",
        " x ",
        " / ",
    ];
    let lower = artist.to_ascii_lowercase();
    let index = SEPARATORS
        .iter()
        .filter_map(|separator| lower.find(separator))
        .min()?;
    let primary = artist[..index].trim();
    (!primary.is_empty()).then_some(primary)
}

async fn lrc_red_hits(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_seconds: Option<f64>,
) -> Result<Vec<LrcRedHit>, String> {
    let mut url = request_url(
        "lrc.red match",
        "https://lrc.red/match.json",
        &[("title", title), ("artist", artist)],
    )?;
    if let Some(duration_seconds) = duration_seconds {
        url.query_pairs_mut()
            .append_pair("duration", &duration_seconds.to_string());
    }
    Ok(get_json::<LrcRedMatches>(client, "lrc.red match", url)
        .await?
        .hits)
}

fn merge_lrc_red_hits(by_title: Vec<LrcRedHit>, by_duration: Vec<LrcRedHit>) -> Vec<LrcRedHit> {
    let mut seen = HashSet::new();
    by_title
        .into_iter()
        .chain(by_duration)
        .filter(|hit| seen.insert(hit.isrc.clone()))
        .collect()
}

fn search_query(title: &str, artist: &str) -> String {
    format!("{title} {artist}")
        .replace(['\'', '’'], " ")
        .trim()
        .to_string()
}

async fn lrc_red_text_hits(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
) -> Result<Vec<LrcRedHit>, String> {
    let url = request_url(
        "lrc.red search",
        "https://lrc.red/search.json",
        &[("q", &search_query(title, artist))],
    )?;
    Ok(get_json::<LrcRedMatches>(client, "lrc.red search", url)
        .await?
        .hits)
}

async fn lrc_red_matches(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Result<Vec<(Candidate, String)>, String> {
    let mut matched = lrc_red_match_candidates(client, title, artist, duration_ms).await?;
    if has_exact_title(&matched, title, artist, duration_ms) {
        return Ok(matched);
    }
    match lrc_red_text_hits(client, title, artist).await {
        Ok(hits) => matched = merge_text_hits(matched, hits),
        Err(_) if !matched.is_empty() => return Ok(matched),
        Err(error) => return Err(error),
    }
    if !has_exact_title(&matched, title, artist, duration_ms) && !title_halves(title).is_empty() {
        matched = merge_half_hits(client, matched, title, artist).await;
    }
    if !has_exact_title(&matched, title, artist, duration_ms)
        && let Some(primary) = primary_artist(artist)
        && let Ok(hits) = lrc_red_text_hits(client, title, primary).await
    {
        matched = merge_text_hits(matched, hits);
    }
    if !has_exact_title(&matched, title, artist, duration_ms)
        && !normalize(artist).is_empty()
        && has_non_latin_letters(artist)
        && let Ok(hits) = lrc_red_text_hits(client, title, "").await
    {
        matched = merge_text_hits(matched, hits);
    }
    Ok(rank_matches(matched, title, artist, duration_ms))
}

fn merge_text_hits(
    mut matched: Vec<(Candidate, String)>,
    hits: Vec<LrcRedHit>,
) -> Vec<(Candidate, String)> {
    let known = matched
        .iter()
        .map(|(_, isrc)| isrc.clone())
        .collect::<HashSet<_>>();
    matched.extend(
        hit_candidates(hits)
            .into_iter()
            .filter(|(_, isrc)| !known.contains(isrc)),
    );
    matched
}

async fn merge_half_hits(
    client: &reqwest::Client,
    mut matched: Vec<(Candidate, String)>,
    title: &str,
    artist: &str,
) -> Vec<(Candidate, String)> {
    let halves = title_halves(title);
    let Some(first) = halves.first() else {
        return matched;
    };
    let (first_hits, second_hits) = tokio::join!(lrc_red_text_hits(client, first, artist), async {
        match halves.get(1) {
            Some(second) => lrc_red_text_hits(client, second, artist).await,
            None => Ok(Vec::new()),
        }
    });
    for hits in [first_hits, second_hits].into_iter().flatten() {
        matched = merge_text_hits(matched, hits);
    }
    matched
}

fn title_halves(title: &str) -> Vec<String> {
    let halves = DASHES
        .iter()
        .filter_map(|dash| title.rsplit_once(dash))
        .max_by_key(|(rest, _)| rest.len())
        .map(|(first, second)| vec![first.trim().to_string(), second.trim().to_string()])
        .unwrap_or_default()
        .into_iter()
        .filter(|half| !half.is_empty())
        .collect::<Vec<_>>();
    if !halves.is_empty() {
        return halves;
    }
    let trimmed = title.trim_end();
    let Some(open) = trimmed
        .strip_suffix(')')
        .and_then(|rest| rest.rfind('(').map(|open| (rest, open)))
    else {
        return Vec::new();
    };
    let (outer, inner) = (open.0[..open.1].trim(), open.0[open.1 + 1..].trim());
    if outer.is_empty()
        || inner.is_empty()
        || has_non_latin_letters(outer) == has_non_latin_letters(inner)
    {
        return Vec::new();
    }
    vec![outer.to_string(), inner.to_string()]
}

fn has_exact_title(
    hits: &[(Candidate, String)],
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> bool {
    let normalized_artist = normalize(artist);
    let normalized_title = canonical_title(title, &normalized_artist);
    hits.iter().any(|(candidate, _)| {
        duration_matches(candidate.duration, duration_ms)
            && track_title_score(candidate, &normalized_title, &normalized_artist) == 4
            && metadata_scores(candidate, &normalized_title, &normalized_artist).1 > 0
    })
}

async fn lrc_red_match_candidates(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Result<Vec<(Candidate, String)>, String> {
    let hits = match duration_ms {
        None => lrc_red_hits(client, title, artist, None).await?,
        Some(duration_ms) => {
            let (by_title, by_duration) = tokio::join!(
                lrc_red_hits(client, title, artist, None),
                lrc_red_hits(
                    client,
                    title,
                    artist,
                    Some((duration_ms as f64 / 1_000.0).round())
                )
            );
            let (hits, failure) = match (by_title, by_duration) {
                (Ok(by_title), Ok(by_duration)) => {
                    (merge_lrc_red_hits(by_title, by_duration), None)
                }
                (Ok(hits), Err(error)) | (Err(error), Ok(hits)) => (hits, Some(error)),
                (Err(error), Err(_)) => return Err(error),
            };
            let ranked = rank_matches(hit_candidates(hits), title, artist, Some(duration_ms));
            if ranked.is_empty()
                && let Some(error) = failure
            {
                return Err(error);
            }
            return Ok(ranked);
        }
    };
    Ok(rank_matches(
        hit_candidates(hits),
        title,
        artist,
        duration_ms,
    ))
}

fn hit_candidates(hits: Vec<LrcRedHit>) -> Vec<(Candidate, String)> {
    hits.into_iter()
        .map(|hit| {
            let candidate = Candidate {
                track_name: hit.title,
                artist_name: hit.artist,
                album_name: hit.album,
                duration: hit.duration,
            };
            (candidate, hit.isrc)
        })
        .collect()
}

async fn search_lrc_red(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
    deadline: std::time::Instant,
) -> Lookup {
    let ranked = lrc_red_matches(client, title, artist, duration_ms)
        .await?
        .into_iter()
        .take(3)
        .collect();
    first_lyrics(client, ranked, deadline).await
}

async fn search_lrc_red_edit(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    edit_ms: u64,
    deadline: std::time::Instant,
) -> Lookup {
    let hits = lrc_red_hits(client, title, artist, None).await?;
    let mut ranked = rank_edit_matches(hit_candidates(hits), title, artist, edit_ms);
    if ranked.is_empty() {
        let hits = lrc_red_text_hits(client, title, artist).await?;
        ranked = rank_edit_matches(hit_candidates(hits), title, artist, edit_ms);
    }
    if ranked.is_empty() && !normalize(artist).is_empty() && has_non_latin_letters(artist) {
        let hits = lrc_red_text_hits(client, title, "").await?;
        ranked = rank_edit_matches(hit_candidates(hits), title, artist, edit_ms);
    }
    first_lyrics(client, ranked.into_iter().take(1).collect(), deadline).await
}

async fn first_lyrics(
    client: &reqwest::Client,
    ranked: Vec<(Candidate, String)>,
    deadline: std::time::Instant,
) -> Lookup {
    let started_at = std::time::Instant::now();
    let found = first_found(ranked.clone(), |isrc: String| async move {
        fetch_lrc_red_ttml(client, &isrc).await
    })
    .await?;
    let found = match found {
        Some((candidate, isrc, lyrics)) if lacks_romanization(&lyrics) => {
            let later = ranked
                .iter()
                .skip_while(|(_, other)| *other != isrc)
                .skip(1)
                .cloned()
                .collect::<Vec<_>>();
            let romanized = tokio::time::timeout(
                deadline.saturating_duration_since(std::time::Instant::now()),
                first_found(later, |isrc: String| async move {
                    Ok(fetch_lrc_red_ttml(client, &isrc)
                        .await?
                        .filter(|lyrics| !lacks_romanization(lyrics)))
                }),
            )
            .await
            .ok()
            .and_then(|result| result.ok().flatten());
            romanized.or(Some((candidate, isrc, lyrics)))
        }
        found => found,
    };
    let Some((candidate, isrc, lyrics)) = found else {
        println!(
            "[latency] lrc.red total={}ms no match",
            started_at.elapsed().as_millis()
        );
        return Ok(None);
    };
    println!(
        "[latency] lrc.red total={}ms isrc={isrc}",
        started_at.elapsed().as_millis()
    );
    Ok(Some(build_result(candidate, lyrics, "lrc.red")))
}

fn lacks_romanization(lyrics: &Lyrics) -> bool {
    lyrics.lines.iter().all(|line| line.romanized.is_none()) && lyrics_have_japanese(lyrics)
}

async fn fetch_lrc_red_ttml(
    client: &reqwest::Client,
    isrc: &str,
) -> Result<Option<Lyrics>, String> {
    let response = client
        .get(lrc_red_song_url(
            "lrc.red lyrics",
            &[&format!("{isrc}.ttml")],
        )?)
        .send()
        .await
        .map_err(|error| provider_error("lrc.red lyrics", error))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(status_error("lrc.red lyrics", response.status()));
    }
    let ttml = response
        .text()
        .await
        .map_err(|error| provider_error("lrc.red lyrics", error))?;
    Ok(ttml::parse(&ttml))
}

const WORD_SYNC_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Deserialize)]
struct LrcRedSong {
    #[serde(default)]
    lyrics: LrcRedLyrics,
}

#[derive(Deserialize, Default)]
struct LrcRedLyrics {
    #[serde(default)]
    lines: Vec<LrcRedLine>,
}

#[derive(Deserialize)]
struct LrcRedLine {
    #[serde(default)]
    words: Vec<Vec<LrcRedWord>>,
}

#[derive(Deserialize)]
struct LrcRedWord {
    text: String,
    begin: f64,
    end: f64,
}

fn seconds_to_ms(seconds: f64) -> u64 {
    (seconds * 1_000.0).round().max(0.0) as u64
}

fn song_to_lyrics(song: &LrcRedSong) -> Option<Lyrics> {
    let mut lines = song
        .lyrics
        .lines
        .iter()
        .filter_map(|line| {
            let words = line
                .words
                .iter()
                .filter(|word| !word.is_empty())
                .collect::<Vec<_>>();
            let first = words.first()?.first()?;
            let last_index = words.len() - 1;
            let segments = words
                .iter()
                .enumerate()
                .map(|(index, word)| {
                    let mut text = word
                        .iter()
                        .map(|syllable| syllable.text.as_str())
                        .collect::<String>();
                    if index != last_index {
                        text.push(' ');
                    }
                    Segment {
                        start_ms: seconds_to_ms(word[0].begin),
                        end_ms: seconds_to_ms(word[word.len() - 1].end),
                        text,
                    }
                })
                .collect::<Vec<_>>();
            let start_ms = seconds_to_ms(first.begin);
            let end_ms = segments.iter().map(|s| s.end_ms).max().unwrap_or(start_ms);
            Some(Line {
                start_ms,
                end_ms,
                voice: 0,
                text: LineText {
                    segments,
                    background: Vec::new(),
                },
                romanized: None,
                translation: None,
            })
        })
        .collect::<Vec<_>>();
    lines.sort_by_key(|line| line.start_ms);
    (!lines.is_empty()).then_some(Lyrics { lines })
}

async fn sync_lrc_red_words(
    client: &reqwest::Client,
    isrc: &str,
) -> Result<Option<Lyrics>, String> {
    let response = client
        .post(lrc_red_song_url("lrc.red sync", &[isrc, "sync"])?)
        .timeout(WORD_SYNC_TIMEOUT)
        .send()
        .await
        .map_err(|error| provider_error("lrc.red sync", error))?;
    let status = response.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(status_error("lrc.red sync", status));
    }
    if status.is_client_error() {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(status_error("lrc.red sync", status));
    }
    let song = response
        .json::<LrcRedSong>()
        .await
        .map_err(|error| provider_error("lrc.red sync", error))?;
    Ok(song_to_lyrics(&song).filter(Lyrics::is_word_timed))
}

pub async fn sync_words(title: &str, artist: &str, duration_ms: Option<u64>) -> Lookup {
    let started_at = std::time::Instant::now();
    let client = http_client()?;
    let (title, artist) = (&clean_tag(title), &clean_artist(artist));
    let mut matches = lrc_red_matches(client, title, artist, duration_ms).await?;
    if matches.is_empty()
        && let Some(primary) = primary_artist(artist)
    {
        matches = lrc_red_matches(client, title, primary, duration_ms).await?;
    }
    if matches.is_empty() {
        for (alternate_title, alternate_artist) in fallback_queries(title, artist, duration_ms) {
            matches =
                lrc_red_matches(client, &alternate_title, &alternate_artist, duration_ms).await?;
            if !matches.is_empty() {
                break;
            }
        }
    }
    let ranked = matches.into_iter().take(3).collect();
    let found = first_found(ranked, |isrc: String| async move {
        sync_lrc_red_words(client, &isrc).await
    })
    .await?;
    let Some((candidate, isrc, synced)) = found else {
        println!(
            "[latency] lrc.red sync total={}ms not timed",
            started_at.elapsed().as_millis()
        );
        return Ok(None);
    };
    println!(
        "[latency] lrc.red sync total={}ms isrc={isrc}",
        started_at.elapsed().as_millis()
    );
    Ok(Some(build_result(candidate, synced, "lrc.red")))
}

const LRCLIB_DURATION_TOLERANCE_MS: u64 = 2_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrclibTrack {
    track_name: Option<String>,
    artist_name: Option<String>,
    album_name: Option<String>,
    duration: Option<f64>,
    synced_lyrics: Option<String>,
    #[serde(default, rename = "lyricsfile")]
    lyrics_file: Option<String>,
    #[serde(default)]
    has_word_sync: bool,
}

async fn lrclib_search(
    client: &reqwest::Client,
    title: &str,
    artist: Option<&str>,
) -> Result<Vec<LrclibTrack>, String> {
    let mut params = vec![("track_name", title)];
    params.extend(artist.map(|artist| ("artist_name", artist)));
    let url = request_url("LRCLIB search", "https://lrclib.net/api/search", &params)?;
    get_json(client, "LRCLIB search", url).await
}

async fn lrclib_text_search(
    client: &reqwest::Client,
    query: &str,
) -> Result<Vec<LrclibTrack>, String> {
    let url = request_url(
        "LRCLIB search",
        "https://lrclib.net/api/search",
        &[("q", query)],
    )?;
    get_json(client, "LRCLIB search", url).await
}

async fn get_json<T: DeserializeOwned>(
    client: &reqwest::Client,
    provider: &str,
    url: reqwest::Url,
) -> Result<T, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| provider_error(provider, error))?;
    if !response.status().is_success() {
        return Err(status_error(provider, response.status()));
    }
    response
        .json::<T>()
        .await
        .map_err(|error| provider_error(provider, error))
}

fn pick_lrclib_lyrics(
    tracks: Vec<LrclibTrack>,
    title: &str,
    artist: &str,
    length: Length,
) -> Option<(Candidate, Lyrics)> {
    let normalized_artist = normalize(artist);
    let titles = [Some(title.to_string()), base_title(title)]
        .into_iter()
        .flatten()
        .map(|title| canonical_title(&title, &normalized_artist))
        .collect::<Vec<_>>();
    let mut matching = tracks
        .into_iter()
        .map(|track| {
            let candidate = Candidate {
                track_name: track.track_name,
                artist_name: track.artist_name,
                album_name: track.album_name,
                duration: track.duration,
            };
            (
                candidate,
                track.synced_lyrics,
                track.lyrics_file,
                track.has_word_sync,
            )
        })
        .filter(|(candidate, synced, lyrics_file, has_word_sync)| {
            (*has_word_sync
                || synced.as_deref().is_some_and(|lrc| !lrc.trim().is_empty())
                || lyrics_file.is_some())
                && length.admits(candidate.duration)
                && titles.iter().any(|title| {
                    track_title_score(candidate, title, &normalized_artist) == 4
                        && metadata_scores(candidate, title, &normalized_artist).1 > 0
                })
                && (matches!(length, Length::Exactly(_))
                    || !artist_unverified(candidate, &normalized_artist))
        })
        .collect::<Vec<_>>();
    drop_ambiguous(
        &mut matching,
        |(candidate, _, _, _)| candidate,
        &normalized_artist,
    );
    let japanese_song = has_japanese_script(title) || has_japanese_script(artist);
    let mut parsed = matching
        .into_iter()
        .filter_map(|(candidate, synced, lyrics_file, has_word_sync)| {
            let lyrics = lyrics_file
                .as_deref()
                .filter(|_| has_word_sync)
                .and_then(parse_lyricsfile)
                .or_else(|| {
                    synced
                        .as_deref()
                        .and_then(|lrc| parse_lrc(lrc, candidate.duration))
                })
                .or_else(|| lyrics_file.as_deref().and_then(parse_lyricsfile))?;
            Some((candidate, lyrics))
        })
        .collect::<Vec<_>>();
    parsed.sort_by_key(|(candidate, lyrics)| {
        (
            japanese_song && !lyrics_have_japanese(lyrics),
            !covers_song(lyrics, candidate.duration),
            !lyrics.is_word_timed(),
            duration_difference_ms(candidate.duration, Some(length.target_ms())),
        )
    });
    parsed.into_iter().next()
}

fn covers_song(lyrics: &Lyrics, duration_seconds: Option<f64>) -> bool {
    let (Some(last), Some(seconds)) = (lyrics.lines.last(), duration_seconds) else {
        return true;
    };
    last.start_ms as f64 * 2.0 >= seconds * 1_000.0
}

fn is_japanese_char(char: char) -> bool {
    matches!(char,
        '\u{3040}'..='\u{30FF}' | '\u{31F0}'..='\u{31FF}' | '\u{4E00}'..='\u{9FFF}'
        | '\u{3400}'..='\u{4DBF}' | '\u{FF66}'..='\u{FF9F}')
}

fn has_japanese_script(text: &str) -> bool {
    text.chars().any(is_japanese_char)
}

fn lyrics_have_japanese(lyrics: &Lyrics) -> bool {
    lyrics.lines.iter().any(|line| {
        line.text
            .segments
            .iter()
            .any(|segment| has_japanese_script(&segment.text))
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Length {
    Exactly(u64),
    AtLeast(u64),
}

impl Length {
    fn target_ms(self) -> u64 {
        match self {
            Length::Exactly(ms) | Length::AtLeast(ms) => ms,
        }
    }

    fn admits(self, candidate_seconds: Option<f64>) -> bool {
        match self {
            Length::Exactly(ms) => {
                duration_difference_ms(candidate_seconds, Some(ms)) <= LRCLIB_DURATION_TOLERANCE_MS
            }
            Length::AtLeast(ms) => candidate_seconds
                .filter(|seconds| seconds.is_finite())
                .is_some_and(|seconds| (seconds * 1_000.0) as u64 + 1_000 >= ms),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct LrclibQuery {
    search: (String, Option<String>),
    title: String,
    artist: String,
    edit: bool,
}

fn lrclib_queries(title: &str, artist: &str) -> Vec<LrclibQuery> {
    fn searches(title: &str, artist: &str) -> Vec<(String, Option<String>)> {
        let primary = primary_artist(artist);
        let base = base_title(title);
        let mut searches = vec![(title.to_string(), Some(artist.to_string()))];
        if let Some(primary) = primary {
            searches.push((title.to_string(), Some(primary.to_string())));
        }
        if let Some(base) = &base {
            searches.push((base.clone(), Some(artist.to_string())));
        }
        if let (Some(base), Some(primary)) = (base.clone(), primary) {
            searches.push((base, Some(primary.to_string())));
        }
        if !normalize(artist).is_empty() && has_non_latin_letters(artist) {
            searches.push((title.to_string(), None));
            searches.extend(base.map(|base| (base, None)));
        }
        searches
    }

    let mut queries = Vec::new();
    let mut add = |search: (String, Option<String>), title: &str, artist: &str, edit: bool| {
        let query = LrclibQuery {
            search,
            title: title.to_string(),
            artist: artist.to_string(),
            edit,
        };
        if !queries.contains(&query) {
            queries.push(query);
        }
    };
    for search in searches(title, artist) {
        add(search, title, artist, false);
    }
    for (split_title, split_artist) in dash_title_queries(title) {
        for search in searches(&split_title, &split_artist) {
            add(search, &split_title, &split_artist, false);
        }
    }
    for half in title_halves(title) {
        for search in searches(&half, artist) {
            add(search, &half, artist, false);
        }
    }
    if let Some(full) = strip_edit_marker(title) {
        for search in searches(&full, artist) {
            add(search, &full, artist, true);
        }
    }
    queries
}

async fn fetch_lrclib(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Lookup {
    let Some(duration_ms) = duration_ms else {
        return Ok(None);
    };
    let (title, artist) = (clean_tag(title), clean_artist(artist));
    let started_at = std::time::Instant::now();
    let found = |candidate: Candidate, lyrics: Lyrics| -> Lookup {
        println!(
            "[latency] lrclib total={}ms track={:?}",
            started_at.elapsed().as_millis(),
            candidate.track_name
        );
        Ok(Some(build_result(candidate, lyrics, "LRCLIB")))
    };
    let text_query = format!("{title} {artist}").trim().to_string();
    let mut failure = None;
    for query in lrclib_queries(&title, &artist) {
        let (search_title, search_artist) = &query.search;
        match lrclib_search(client, search_title, search_artist.as_deref()).await {
            Ok(tracks) => {
                let length = if query.edit {
                    Length::AtLeast(duration_ms)
                } else {
                    Length::Exactly(duration_ms)
                };
                let Some((candidate, lyrics)) =
                    pick_lrclib_lyrics(tracks, &query.title, &query.artist, length)
                else {
                    continue;
                };
                if !lyrics.is_word_timed() {
                    let budget =
                        LRCLIB_TIMEOUT.saturating_sub(started_at.elapsed() + FOLLOW_UP_MARGIN);
                    match tokio::time::timeout(budget, lrclib_text_search(client, &text_query))
                        .await
                    {
                        Ok(Ok(tracks)) => {
                            if let Some((candidate, lyrics)) =
                                pick_lrclib_lyrics(tracks, &query.title, &query.artist, length)
                                    .filter(|(_, lyrics)| lyrics.is_word_timed())
                            {
                                return found(candidate, lyrics);
                            }
                        }
                        Ok(Err(error)) if is_rate_limited(&error) => return Err(error),
                        _ => {}
                    }
                }
                return found(candidate, lyrics);
            }
            Err(error) if is_rate_limited(&error) => return Err(error),
            Err(error) => failure = Some(error),
        }
    }
    match lrclib_text_search(client, &text_query).await {
        Ok(tracks) => {
            if let Some((candidate, lyrics)) =
                pick_lrclib_lyrics(tracks, &title, &artist, Length::Exactly(duration_ms))
            {
                return found(candidate, lyrics);
            }
        }
        Err(error) if is_rate_limited(&error) => return Err(error),
        Err(error) => failure = Some(error),
    }
    println!(
        "[latency] lrclib total={}ms no match",
        started_at.elapsed().as_millis()
    );
    failure.map_or(Ok(None), Err)
}

const UNISON_URL: &str = "https://unison.betterlyrics.org/lyrics";

const UNISON_RESULTS: &str = "20";

#[derive(Deserialize)]
struct UnisonReply<T> {
    data: Option<T>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnisonEntry {
    id: u64,
    song: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration: Option<f64>,
    format: Option<String>,
    sync_type: Option<String>,
    lyrics: Option<String>,
}

impl UnisonEntry {
    fn is_timed(&self) -> bool {
        matches!(self.sync_type.as_deref(), Some("richsync" | "linesync"))
            && matches!(self.format.as_deref(), Some("ttml" | "lrc"))
    }
}

async fn unison_search(client: &reqwest::Client, query: &str) -> Result<Vec<UnisonEntry>, String> {
    let url = request_url(
        "Unison search",
        &format!("{UNISON_URL}/search"),
        &[("q", query), ("limit", UNISON_RESULTS)],
    )?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| provider_error("Unison search", error))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if !response.status().is_success() {
        return Err(status_error("Unison search", response.status()));
    }
    let reply = response
        .json::<UnisonReply<Vec<UnisonEntry>>>()
        .await
        .map_err(|error| provider_error("Unison search", error))?;
    Ok(reply.data.unwrap_or_default())
}

async fn unison_lyrics(client: &reqwest::Client, id: u64) -> Result<Option<Lyrics>, String> {
    let url = Url::parse(&format!("{UNISON_URL}/{id}"))
        .map_err(|error| provider_error("Unison lyrics", error))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| provider_error("Unison lyrics", error))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(status_error("Unison lyrics", response.status()));
    }
    let entry = response
        .json::<UnisonReply<UnisonEntry>>()
        .await
        .map_err(|error| provider_error("Unison lyrics", error))?
        .data;
    Ok(entry.and_then(|entry| {
        let text = entry.lyrics.filter(|text| !text.trim().is_empty())?;
        match entry.format.as_deref() {
            Some("ttml") => ttml::parse(&text),
            Some("lrc") => parse_lrc(&text, None),
            _ => None,
        }
    }))
}

const UNISON_ROUNDING_MS: u64 = 500;

fn pick_unison_entries(
    entries: Vec<UnisonEntry>,
    title: &str,
    artist: &str,
    length: Length,
) -> Vec<(Candidate, UnisonEntry)> {
    let normalized_artist = normalize(artist);
    let hits = entries
        .into_iter()
        .filter(UnisonEntry::is_timed)
        .map(|entry| {
            let candidate = Candidate {
                track_name: entry.song.clone(),
                artist_name: entry.artist.clone(),
                album_name: entry.album.clone(),
                duration: entry.duration,
            };
            (candidate, entry)
        })
        .filter(|(candidate, _)| match length {
            Length::Exactly(ms) => {
                duration_difference_ms(candidate.duration, Some(ms))
                    <= LRCLIB_DURATION_TOLERANCE_MS + UNISON_ROUNDING_MS
            }
            Length::AtLeast(_) => length.admits(candidate.duration),
        })
        .collect::<Vec<_>>();
    let mut ranked = match length {
        Length::Exactly(ms) => rank_matches(hits, title, artist, Some(ms)),
        Length::AtLeast(ms) => rank_edit_matches(hits, title, artist, ms),
    };
    let wanted = [
        Some(title.to_string()),
        base_title(title),
        without_feature_credit(title),
    ]
    .into_iter()
    .flatten()
    .map(|title| canonical_title(&title, &normalized_artist))
    .collect::<Vec<_>>();
    ranked.retain(|(candidate, _)| unison_title_matches(candidate, &wanted, &normalized_artist));
    ranked
}

fn unison_title_matches(candidate: &Candidate, wanted: &[String], normalized_artist: &str) -> bool {
    let Some(name) = candidate
        .track_name
        .as_deref()
        .filter(|name| !name.is_empty())
        .or(candidate.album_name.as_deref())
    else {
        return false;
    };
    [
        Some(name.to_string()),
        base_title(name),
        without_feature_credit(name),
    ]
    .into_iter()
    .flatten()
    .map(|name| canonical_title(&name, normalized_artist))
    .any(|name| {
        wanted.iter().any(|wanted| {
            !name.is_empty()
                && !wanted.is_empty()
                && (name == *wanted
                    || same_words(&name, wanted)
                    || has_words_in_order(&name, wanted))
        })
    })
}

async fn fetch_unison(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Lookup {
    let Some(duration_ms) = duration_ms else {
        return Ok(None);
    };
    const ENTRIES_PER_SEARCH: usize = 3;
    let (title, artist) = (clean_tag(title), clean_artist(artist));
    let started_at = std::time::Instant::now();
    let mut asked = HashSet::new();
    let mut tried = HashSet::new();
    let mut failure = None;
    for query in lrclib_queries(&title, &artist) {
        let (search_title, search_artist) = &query.search;
        let words = match search_artist {
            Some(artist) => format!("{search_title} {artist}"),
            None => search_title.clone(),
        };
        if !asked.insert(words.clone()) {
            continue;
        }
        let entries = match unison_search(client, &words).await {
            Ok(entries) => entries,
            Err(error) if is_rate_limited(&error) => return Err(error),
            Err(error) => {
                failure = Some(error);
                continue;
            }
        };
        let length = if query.edit {
            Length::AtLeast(duration_ms)
        } else {
            Length::Exactly(duration_ms)
        };
        let ranked = pick_unison_entries(entries, &query.title, &query.artist, length)
            .into_iter()
            .filter(|(_, entry)| tried.insert(entry.id))
            .take(ENTRIES_PER_SEARCH)
            .map(|(candidate, entry)| (candidate, entry.id))
            .collect::<Vec<_>>();
        match first_found(ranked, |id| unison_lyrics(client, id)).await {
            Ok(Some((candidate, _, lyrics))) => {
                println!(
                    "[latency] unison total={}ms track={:?}",
                    started_at.elapsed().as_millis(),
                    candidate.track_name
                );
                return Ok(Some(build_result(candidate, lyrics, "Unison")));
            }
            Ok(None) => {}
            Err(error) if is_rate_limited(&error) => return Err(error),
            Err(error) => failure = Some(error),
        }
    }
    println!(
        "[latency] unison total={}ms no match",
        started_at.elapsed().as_millis()
    );
    failure.map_or(Ok(None), Err)
}

#[derive(Deserialize)]
struct LyricsFile {
    version: String,
    #[serde(default)]
    lines: Vec<LyricsFileLine>,
}

#[derive(Deserialize)]
struct LyricsFileLine {
    text: String,
    start_ms: u64,
    end_ms: Option<u64>,
    #[serde(default)]
    words: Vec<LyricsFileWord>,
}

#[derive(Deserialize)]
struct LyricsFileWord {
    text: String,
    start_ms: u64,
    end_ms: Option<u64>,
}

fn parse_lyricsfile(yaml: &str) -> Option<Lyrics> {
    let file: LyricsFile = serde_yaml_ng::from_str(yaml).ok()?;
    if file.version != "1.0" {
        return None;
    }
    let mut entries = file.lines;
    entries.sort_by_key(|line| line.start_ms);
    let lines = entries
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            let end_ms = line
                .end_ms
                .filter(|end_ms| *end_ms >= line.start_ms)
                .or_else(|| entries.get(index + 1).map(|next| next.start_ms))
                .or_else(|| {
                    line.words
                        .iter()
                        .map(|word| word.end_ms.unwrap_or(word.start_ms))
                        .max()
                })
                .unwrap_or_else(|| line.start_ms.saturating_add(5_000))
                .max(line.start_ms);
            let words = line
                .words
                .iter()
                .filter(|word| !word.text.trim().is_empty())
                .collect::<Vec<_>>();
            let mut segments = words
                .iter()
                .enumerate()
                .map(|(index, word)| {
                    let end_ms = word
                        .end_ms
                        .filter(|end_ms| *end_ms >= word.start_ms)
                        .or_else(|| words.get(index + 1).map(|next| next.start_ms))
                        .unwrap_or(end_ms)
                        .max(word.start_ms);
                    Segment {
                        start_ms: word.start_ms,
                        end_ms,
                        text: word.text.clone(),
                    }
                })
                .collect::<Vec<_>>();
            if segments.is_empty() {
                let text = ttml::collapse_whitespace(&line.text);
                if text.is_empty() {
                    return None;
                }
                segments.push(Segment {
                    start_ms: line.start_ms,
                    end_ms,
                    text,
                });
            }
            Some(Line {
                start_ms: line.start_ms,
                end_ms,
                voice: 0,
                text: LineText {
                    segments,
                    background: Vec::new(),
                },
                romanized: None,
                translation: None,
            })
        })
        .collect::<Vec<_>>();
    (!lines.is_empty()).then_some(Lyrics { lines })
}

fn parse_lrc(lrc: &str, duration_seconds: Option<f64>) -> Option<Lyrics> {
    let mut entries: Vec<(u64, String)> = Vec::new();
    for raw in lrc.lines() {
        let mut rest = raw.trim_start();
        let mut stamps = Vec::new();
        while let Some(after) = rest.strip_prefix('[') {
            let Some((tag, tail)) = after.split_once(']') else {
                break;
            };
            let Some(stamp_ms) = parse_lrc_stamp(tag) else {
                break;
            };
            stamps.push(stamp_ms);
            rest = tail.trim_start();
        }
        let text = strip_lrc_word_stamps(rest);
        entries.extend(stamps.into_iter().map(|stamp_ms| (stamp_ms, text.clone())));
    }
    entries.sort_by_key(|(start_ms, _)| *start_ms);

    let last_end_ms = duration_seconds
        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
        .map(|seconds| (seconds * 1_000.0).round() as u64);
    let lines = entries
        .iter()
        .enumerate()
        .filter(|(_, (_, text))| !text.is_empty())
        .map(|(index, (start_ms, text))| {
            let end_ms = entries
                .get(index + 1)
                .map(|(next_ms, _)| *next_ms)
                .or(last_end_ms)
                .unwrap_or_else(|| start_ms.saturating_add(5_000))
                .max(*start_ms);
            Line {
                start_ms: *start_ms,
                end_ms,
                voice: 0,
                text: LineText {
                    segments: vec![Segment {
                        start_ms: *start_ms,
                        end_ms,
                        text: text.clone(),
                    }],
                    background: Vec::new(),
                },
                romanized: None,
                translation: None,
            }
        })
        .collect::<Vec<_>>();
    (!lines.is_empty()).then_some(Lyrics { lines })
}

fn parse_lrc_stamp(tag: &str) -> Option<u64> {
    let (minutes, seconds) = tag.split_once(':')?;
    if minutes.is_empty() || !minutes.chars().all(|char| char.is_ascii_digit()) {
        return None;
    }
    if seconds.is_empty()
        || !seconds
            .chars()
            .all(|char| char.is_ascii_digit() || char == '.')
    {
        return None;
    }
    let minutes = minutes.parse::<u64>().ok()?;
    let seconds = seconds.parse::<f64>().ok()?;
    Some(
        minutes
            .saturating_mul(60_000)
            .saturating_add((seconds * 1_000.0).round() as u64),
    )
}

fn strip_lrc_word_stamps(text: &str) -> String {
    let mut stripped = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('<') {
        let (before, from_open) = rest.split_at(open);
        match from_open
            .split_once('>')
            .filter(|(tag, _)| parse_lrc_stamp(&tag[1..]).is_some())
        {
            Some((_, after)) => {
                stripped.push_str(before);
                rest = after;
            }
            None => {
                stripped.push_str(before);
                stripped.push('<');
                rest = &from_open[1..];
            }
        }
    }
    stripped.push_str(rest);
    ttml::collapse_whitespace(&stripped)
}

#[cfg(test)]
mod live;

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn tags_are_cleaned_the_way_the_providers_write_them() {
        assert_eq!(
            clean_tag("\u{FF2C}\u{FF45}\u{FF4D}\u{FF4F}\u{FF4E}\u{3000}\u{FF01}"),
            "Lemon !"
        );
        assert_eq!(clean_tag("ゼ"), "ゼ");
        assert_eq!(clean_tag("セ\u{3099}"), "ゼ");
        assert_eq!(clean_artist("Kenshi Yonezu - Topic"), "Kenshi Yonezu");
        assert_eq!(clean_artist("Topic"), "Topic");
        assert_eq!(normalize("\u{FF2C}ＥＭＯＮ"), "lemon");
    }

    #[test]
    fn a_video_label_is_not_part_of_the_title() {
        assert_eq!(
            base_title("Lemon (Official Video)").as_deref(),
            Some("Lemon")
        );
        assert_eq!(base_title("Lemon [Lyric Video]").as_deref(), Some("Lemon"));
        assert_eq!(
            base_title("Lemon - Official Audio").as_deref(),
            Some("Lemon")
        );
        assert_eq!(base_title("Video Killed the Radio Star"), None);
        assert_eq!(base_title("Lemon (Live)"), None);
        assert_eq!(
            base_title("Flower In A Hurricane [from GTAVI]").as_deref(),
            Some("Flower In A Hurricane")
        );
        assert_eq!(
            base_title("Starting From Zero (feat. Michael McDonald)").as_deref(),
            Some("Starting From Zero")
        );
    }

    #[test]
    fn lrclib_lyrics_in_japanese_come_before_romaji_for_a_japanese_song() {
        let romaji = Some("[00:01.00] Yume nara ba dore hodo yokatta deshou");
        let japanese = Some("[00:01.00] 夢ならばどれほどよかったでしょう");
        let tracks = vec![
            lrclib_track("Lemon", "米津玄師", Some(256.0), romaji),
            lrclib_track("Lemon", "米津玄師", Some(256.3), japanese),
        ];
        let (_, lyrics) =
            pick_lrclib_lyrics(tracks, "Lemon", "米津玄師", Length::Exactly(256_000)).unwrap();
        assert!(lyrics_have_japanese(&lyrics));
        let tracks = vec![
            lrclib_track("Lemon", "Kenshi Yonezu", Some(256.0), romaji),
            lrclib_track("Lemon", "Kenshi Yonezu", Some(256.3), japanese),
        ];
        let (_, lyrics) =
            pick_lrclib_lyrics(tracks, "Lemon", "Kenshi Yonezu", Length::Exactly(256_000)).unwrap();
        assert!(!lyrics_have_japanese(&lyrics));
    }

    #[test]
    fn japanese_lyrics_without_a_romanization_are_told_from_those_with_one() {
        let lyrics = parse_lrc("[00:01.00] 夢ならば", Some(5.0)).unwrap();
        assert!(lacks_romanization(&lyrics));
        let latin = parse_lrc("[00:01.00] Yume nara ba", Some(5.0)).unwrap();
        assert!(!lacks_romanization(&latin));
    }

    fn result_of(title: &str, artist: &str) -> LyricsResult {
        LyricsResult {
            track_name: title.to_string(),
            artist_name: artist.to_string(),
            album_name: String::new(),
            duration: None,
            word_timed: false,
            source: "lrc.red",
            lines: Vec::new(),
        }
    }

    #[test]
    fn lyrics_are_confirmed_only_by_the_playing_title_and_artist() {
        let confirms =
            |title: &str, artist: &str, found: LyricsResult| confirms_song(&found, title, artist);
        assert!(confirms(
            "Lemon",
            "Kenshi Yonezu",
            result_of("Lemon", "Kenshi Yonezu")
        ));
        assert!(confirms(
            "Lemon (TV Size)",
            "Kenshi Yonezu",
            result_of("Lemon", "Kenshi Yonezu")
        ));
        assert!(confirms(
            "Lemon",
            "Kenshi Yonezu & X",
            result_of("Lemon", "Kenshi Yonezu")
        ));
        assert!(confirms(
            "秦 基博 - ひまわりの約束",
            "Unknown Channel",
            result_of("ひまわりの約束", "秦 基博")
        ));
        assert!(!confirms(
            "Lemon",
            "米津玄師",
            result_of("Lemon", "Kenshi Yonezu")
        ));
        assert!(!confirms(
            "うっせぇわ",
            "Ado",
            result_of("BINKUSUNO SAKE", "Ado")
        ));
        assert!(!confirms("うっせぇわ", "Ado", result_of("Usseewa", "Ado")));
    }

    #[test]
    fn two_unrelated_artists_of_the_katakana_credited_song_make_it_ambiguous() {
        let hits = || {
            vec![
                (
                    candidate("Albachiara", "Mauro Martins, Rubinho", 246.0),
                    "cover",
                ),
                (candidate("Albachiara", "Vasco Rossi", 245.0), "original"),
            ]
        };
        assert!(rank_matches(hits(), "Albachiara", "ヴァスコ・ロッシ", Some(245_000)).is_empty());
        let one = vec![
            (candidate("Albachiara", "The Vasco Rossi", 245.0), "a"),
            (candidate("Albachiara", "Vasco Rossi", 244.0), "b"),
        ];
        assert_eq!(
            rank_matches(one, "Albachiara", "ヴァスコ・ロッシ", Some(245_000)).len(),
            2
        );
        let named = vec![
            (candidate("Albachiara", "Mauro Martins", 246.0), "cover"),
            (candidate("Albachiara", "ヴァスコ・ロッシ", 245.0), "named"),
        ];
        let ranked = rank_matches(named, "Albachiara", "ヴァスコ・ロッシ", Some(245_000));
        assert_eq!(ranked[0].1, "named");
    }

    #[test]
    fn an_artist_mixing_scripts_is_told_from_one_that_shares_none_of_its_words() {
        let credit = |artist: &str| candidate("Cry Baby", artist, 240.0);
        let playing = normalize("Official髭男dism");
        assert!(artist_conflicts(
            &credit("Clean Bandit, Anne-Marie, David Guetta"),
            &playing
        ));
        assert!(!artist_conflicts(
            &credit("Official HIGE DANdism"),
            &playing
        ));
        assert!(!artist_conflicts(&credit("Official胡子男dism"), &playing));
        assert!(!artist_conflicts(
            &credit("オフィシャル髭男ディズム"),
            &playing
        ));
    }

    #[test]
    fn an_edit_is_the_full_version_only_when_its_artist_is_the_playing_one() {
        let hits = vec![
            (candidate("Lemon", "N.E.R.D, Rihanna", 220.0), "other"),
            (candidate("Lemon", "Kenshi Yonezu", 256.0), "song"),
        ];
        assert!(rank_edit_matches(hits.clone(), "Lemon", "米津玄師", 102_000).is_empty());
        let ranked = rank_edit_matches(hits, "Lemon", "Kenshi Yonezu", 102_000);
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].1, "song");
    }

    #[test]
    fn the_credit_most_hits_agree_on_is_the_katakana_credited_songs_even_misspelled() {
        let hits = vec![
            (candidate("Strani amori", "Laura Pausini", 256.0), 1),
            (candidate("Strani amori", "Laura Pausini", 256.0), 2),
            (candidate("Strani amori", "Laura Pausino", 255.0), 3),
            (candidate("Strani amori", "Someone Else", 255.0), 4),
        ];
        let ranked = rank_matches(hits, "Strani Amori", "ラウラ・パウジーニ", Some(255_000));
        assert_eq!(ranked.len(), 3);
        assert!(
            ranked
                .iter()
                .all(|(hit, _)| hit.artist_name.as_deref() != Some("Someone Else"))
        );
    }

    #[test]
    fn a_title_naming_the_song_twice_in_brackets_is_searched_by_each_name() {
        assert_eq!(title_halves("紅(KURENAI)"), ["紅", "KURENAI"]);
        assert_eq!(title_halves("Lemon (feat. X)"), Vec::<String>::new());
        assert_eq!(title_halves("Song (Live)"), Vec::<String>::new());
        assert_eq!(primary_artist("X JAPAN (X)"), Some("X JAPAN"));
        assert_eq!(edit_distance("pausini", "pausino"), 1);
    }

    #[test]
    fn a_word_added_to_a_long_title_is_still_the_song() {
        assert_eq!(
            score(
                Some("1% Low Battery Girl (feat. ChiliChill)"),
                "1 battery girl feat chilichill"
            ),
            2
        );
        assert_eq!(score(Some("Love Story Of Mine"), "love story"), 2);
        assert_eq!(score(Some("My Big Love"), "my love"), 0);
        assert_eq!(
            score(
                Some("The Great Big Battery Of Girls Today"),
                "the battery girl"
            ),
            0
        );
    }

    fn lyrics_of(title: &str, artist: &str, text: &str) -> LyricsResult {
        let mut found = result_of(title, artist);
        found.lines = parse_lrc(&format!("[00:01.00] {text}"), Some(10.0))
            .map(|lyrics| lyrics.lines)
            .unwrap_or_default();
        found
    }

    fn with_duration(mut found: LyricsResult, seconds: u64) -> LyricsResult {
        found.duration = Some(seconds);
        found
    }

    #[test]
    fn lrclib_confirms_an_unverified_credit_only_with_the_same_words() {
        let (title, artist) = ("Lemon", "米津玄師");
        let duration = Some(256_116);
        let mut red = with_duration(
            lyrics_of("Lemon", "Kenshi Yonezu", "夢ならばどれほどよかったでしょう"),
            256,
        );
        red.word_timed = true;
        let same = with_duration(
            lyrics_of("Lemon", "米津玄師", "夢ならばどれほどよかったでしょう"),
            256,
        );
        assert!(lrclib_confirms(
            &red,
            &Ok(Some(same.clone())),
            title,
            artist,
            duration
        ));
        assert!(!lrclib_confirms(
            &red,
            &Ok(Some(same.clone())),
            title,
            artist,
            None
        ));
        let mut no_duration = red.clone();
        no_duration.duration = None;
        assert!(!lrclib_confirms(
            &no_duration,
            &Ok(Some(same)),
            title,
            artist,
            duration
        ));
        let other = with_duration(lyrics_of("Lemon", "米津玄師", "全く違う歌詞の歌です"), 256);
        assert!(!lrclib_confirms(
            &red,
            &Ok(Some(other)),
            title,
            artist,
            duration
        ));
        let cross_script = with_duration(
            lyrics_of("Lemon", "Kenshi Yonezu", "夢ならばどれほどよかったでしょう"),
            256,
        );
        assert!(!lrclib_confirms(
            &red,
            &Ok(Some(cross_script)),
            title,
            artist,
            duration
        ));
        let mut line_timed = red.clone();
        line_timed.word_timed = false;
        let same = with_duration(
            lyrics_of("Lemon", "米津玄師", "夢ならばどれほどよかったでしょう"),
            256,
        );
        assert!(!lrclib_confirms(
            &line_timed,
            &Ok(Some(same)),
            title,
            artist,
            duration
        ));
        let longer = with_duration(
            lyrics_of("Lemon", "米津玄師", "夢ならばどれほどよかったでしょう"),
            258,
        );
        assert!(!lrclib_confirms(
            &red,
            &Ok(Some(longer)),
            title,
            artist,
            duration
        ));
        assert!(!lrclib_confirms(&red, &Ok(None), title, artist, duration));
        assert!(!lrclib_confirms(
            &red,
            &Err("LRCLIB: timed out".to_string()),
            title,
            artist,
            duration
        ));
    }

    #[test]
    fn lrclib_confirmation_accepts_second_rounding() {
        let (title, artist) = ("初恋", "宇多田ヒカル");
        let mut red = with_duration(lyrics_of("初恋", "Utada", "うるさいほどに高鳴る胸が"), 281);
        red.word_timed = true;
        let same = with_duration(
            lyrics_of("初恋", "宇多田ヒカル", "うるさいほどに高鳴る胸が"),
            281,
        );
        assert!(lrclib_confirms(
            &red,
            &Ok(Some(same)),
            title,
            artist,
            Some(280_880)
        ));
    }

    #[test]
    fn lrclib_replaces_a_hit_that_only_shares_the_artist_and_the_length() {
        let japanese = lyrics_of(
            "『暁の空に、輝ける誓い』",
            "Sān-Z, HOYO-MiX",
            "空の果て 燃える星よ",
        );
        let english = lyrics_of("1% Battery Girl", "Sān-Z", "Three, two, one, wake up");
        let (title, artist) = ("1% Battery Girl (feat. ChiliChill)", "Sān-Z & HOYO-MiX");
        assert!(!confirms_song(&japanese, title, artist));
        assert!(confirms_song(&english, title, artist));
        assert!(lrclib_beats(&japanese, &english, title, artist));
        let same = lyrics_of("1% Battery Girl", "Sān-Z", "Three, two, one, wake up");
        let red = lyrics_of(
            "1% Low Battery Girl (feat. ChiliChill)",
            "Sān-Z & HOYO-MiX",
            "Three, two, one, wake up",
        );
        assert!(!lrclib_beats(&red, &same, title, artist));
    }

    #[test]
    fn a_song_with_a_word_added_beats_another_song_of_the_artist_in_japanese() {
        let hits = vec![
            (
                candidate("『暁の空に、輝ける誓い』", "Sān-Z, HOYO-MiX", 210.596),
                "japanese",
            ),
            (
                candidate(
                    "1% Low Battery Girl (feat. ChiliChill)",
                    "Sān-Z & HOYO-MiX",
                    208.547,
                ),
                "english",
            ),
        ];
        let ranked = rank_matches(
            hits,
            "1% Battery Girl (feat. ChiliChill)",
            "Sān-Z & HOYO-MiX",
            Some(210_400),
        );
        assert_eq!(ranked.first().map(|(_, id)| *id), Some("english"));
    }

    #[test]
    fn a_title_in_both_scripts_is_not_the_playing_song_in_another_script() {
        assert!(!titles_differ_in_script(
            Some("Winner and Loser / 勝者と敗者"),
            "Haruka Kanata"
        ));
        assert!(titles_differ_in_script(Some("遥か彼方"), "Haruka Kanata"));
        assert!(titles_differ_in_script(Some("Haruka Kanata"), "遥か彼方"));
    }

    #[test]
    fn the_studio_recording_credited_in_another_script_beats_a_live_one() {
        let hits = vec![
            (candidate("Via con me (Live)", "Paolo Conte", 168.3), 1),
            (candidate("Via Con Me", "帕羅康提", 166.5), 2),
            (candidate("Via Con Me", "Fiorello", 237.2), 3),
        ];

        let ranked = rank_matches(hits, "Via con me", "Paolo Conte", Some(166_500));

        assert_eq!(ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>(), [2, 1]);
    }

    #[test]
    fn another_script_credit_only_vouches_for_a_matching_title() {
        let hits = vec![
            (candidate("感電", "周杰伦", 166.0), 1),
            (candidate("Via Con Me", "帕羅康提", 166.0), 2),
        ];

        let ranked = rank_matches(hits, "Via con me", "Paolo Conte", Some(166_500));
        assert_eq!(ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>(), [2]);

        let scores = |artist| metadata_scores(&candidate("Song", artist, 100.0), "song", "");
        assert_eq!(scores("アーティスト"), scores("Artist"));
    }

    #[test]
    fn a_cover_by_another_artist_is_not_an_exact_title_hit() {
        let cover = vec![(candidate("Via Con Me", "Fiorello", 166.2), "a".to_string())];
        let studio = vec![(candidate("Via Con Me", "帕羅康提", 166.5), "b".to_string())];

        assert!(!has_exact_title(&cover, "Via con me", "Paolo Conte", None));
        assert!(has_exact_title(&studio, "Via con me", "Paolo Conte", None));
    }

    #[test]
    fn a_wrong_length_exact_hit_does_not_suppress_the_fallbacks() {
        let hit = vec![(
            candidate("JANE DOE", "Kenshi Yonezu", 180.0),
            "cover".to_string(),
        )];

        assert!(has_exact_title(&hit, "JANE DOE", "Kenshi Yonezu", None));
        assert!(!has_exact_title(
            &hit,
            "JANE DOE",
            "Kenshi Yonezu",
            Some(236_000),
        ));
    }

    #[test]
    fn the_text_search_has_no_apostrophes() {
        assert_eq!(
            search_query("L'orchestrina", "Paolo Conte"),
            "L orchestrina Paolo Conte"
        );
        assert_eq!(search_query("Don’t Stop", "Journey"), "Don t Stop Journey");
    }

    fn candidate(track_name: &str, artist_name: &str, duration: f64) -> Candidate {
        Candidate {
            track_name: Some(track_name.to_string()),
            artist_name: Some(artist_name.to_string()),
            album_name: None,
            duration: Some(duration),
        }
    }

    #[test]
    fn metadata_match_outranks_closer_duration() {
        let normalized_artist = normalize("Jace June");
        let normalized_title = canonical_title("Goodbye My Baby", &normalized_artist);
        let expected_duration_ms = Some(182_000);
        let mut results = [
            candidate("Deeper Than It Seems", "Jace June", 182.0),
            candidate("Goodbye My Baby", "Jace June", 194.0),
        ];

        results.sort_by_key(|item| {
            ranking_key(
                item,
                &normalized_title,
                &normalized_artist,
                expected_duration_ms,
            )
        });

        assert_eq!(results[0].track_name.as_deref(), Some("Goodbye My Baby"));
    }

    #[test]
    fn combined_artist_and_title_forms_have_equal_metadata_rank() {
        let normalized_artist = normalize("Jace June");
        let normalized_title = canonical_title("Goodbye My Baby", &normalized_artist);
        let expected_duration_ms = Some(194_000);
        let candidates = [
            candidate("Goodbye My Baby", "Jace June", 194.0),
            candidate("Jace June - Goodbye My Baby", "Jace June", 194.0),
            candidate("Goodbye My Baby - Jace June", "Jace June", 194.0),
        ];

        let keys = candidates.map(|item| {
            ranking_key(
                &item,
                &normalized_title,
                &normalized_artist,
                expected_duration_ms,
            )
        });

        assert_eq!(keys[0], keys[1]);
        assert_eq!(keys[1], keys[2]);
    }

    #[test]
    fn only_durations_within_three_seconds_are_eligible() {
        assert!(duration_matches(Some(177.0), Some(180_000)));
        assert!(duration_matches(Some(183.0), Some(180_000)));
        assert!(!duration_matches(Some(176.999), Some(180_000)));
        assert!(!duration_matches(Some(184.0), Some(180_000)));
        assert!(!duration_matches(Some(215.0), Some(180_000)));
        assert!(!duration_matches(None, Some(180_000)));
        assert!(duration_matches(Some(215.0), None));
    }

    #[test]
    fn rank_matches_rejects_other_lengths_and_unrelated_songs() {
        let hits = vec![
            (
                candidate("Blinding Lights", "The Weeknd", 200.0),
                "original",
            ),
            (
                candidate("Blinding Lights (Remix)", "The Weeknd", 216.0),
                "long remix",
            ),
            (candidate("Other Song", "Other Artist", 200.0), "unrelated"),
        ];

        let ranked = rank_matches(hits, "Blinding Lights", "The Weeknd", Some(200_000));

        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].1, "original");
    }

    #[test]
    fn rank_matches_prefers_the_exact_title_over_a_same_length_variant() {
        let hits = vec![
            (
                candidate("Blinding Lights (Remix)", "The Weeknd", 201.0),
                "remix",
            ),
            (
                candidate("Blinding Lights", "The Weeknd", 202.0),
                "original",
            ),
        ];

        let ranked = rank_matches(hits, "Blinding Lights", "The Weeknd", Some(200_000));

        assert_eq!(ranked[0].1, "original");
    }

    #[test]
    fn rank_matches_does_not_confuse_a_song_with_others_on_the_album_named_after_it() {
        let hits = vec![
            (
                on_album(
                    candidate("Rock and Roll Ain't Noise Pollution", "AC/DC", 255.648),
                    "Back In Black",
                ),
                "other track",
            ),
            (
                on_album(candidate("Back In Black", "AC/DC", 256.0), "Back In Black"),
                "the song",
            ),
        ];

        let ranked = rank_matches(hits, "Back In Black", "AC/DC", Some(255_000));

        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].1, "the song");
    }

    #[test]
    fn rank_matches_rejects_another_song_by_the_same_artist() {
        let hits = vec![(
            candidate("Dirty Deeds Done Dirt Cheap", "AC/DC", 253.0),
            "other song",
        )];

        assert!(rank_matches(hits, "Back In Black", "AC/DC", Some(253_000)).is_empty());
    }

    #[test]
    fn rank_matches_rejects_a_hit_without_a_title_that_only_shares_the_artist() {
        let untitled = Candidate {
            track_name: None,
            artist_name: Some("AC/DC".to_string()),
            album_name: None,
            duration: Some(256.0),
        };

        assert!(
            rank_matches(
                vec![(untitled, "untitled")],
                "Back In Black",
                "AC/DC",
                Some(256_000)
            )
            .is_empty()
        );
    }

    #[test]
    fn rank_matches_accepts_the_artist_alone_when_the_titles_use_different_scripts() {
        let hits = vec![(candidate("夜曲", "周杰伦", 226.0), "hit")];

        assert_eq!(
            rank_matches(hits, "Ye Qu", "周杰伦", Some(226_000)).len(),
            1
        );
    }

    #[test]
    fn rank_matches_accepts_a_hit_when_only_the_artist_script_differs() {
        let hits = vec![(candidate("夜曲", "周杰伦", 226.0), "hit")];

        assert_eq!(
            rank_matches(hits, "夜曲", "Jay Chou", Some(226_000)).len(),
            1
        );
    }

    #[test]
    fn rank_matches_does_not_pass_off_another_song_in_another_script_without_a_length() {
        let hits = vec![(candidate("感電", "Kenshi Yonezu", 264.5), "other song")];

        assert!(rank_matches(hits.clone(), "IRIS OUT", "Kenshi Yonezu", None).is_empty());
        let same = vec![(candidate("IRIS OUT", "Kenshi Yonezu", 153.0), "song")];
        assert_eq!(
            rank_matches(same, "IRIS OUT", "Kenshi Yonezu", None).len(),
            1
        );
    }

    #[test]
    fn a_song_listed_under_the_playing_title_is_not_replaced_by_another_in_another_script() {
        let hits = vec![
            (candidate("AIZO", "King Gnu", 215.858), "aizo"),
            (candidate("ねっこ", "King Gnu", 239.729), "nekko"),
        ];

        assert!(rank_matches(hits, "AIZO", "King Gnu", Some(237_761)).is_empty());
    }

    #[test]
    fn lrclib_is_also_asked_for_the_bare_title_by_the_primary_artist() {
        let searches = |title: &str, artist: &str| {
            lrclib_queries(title, artist)
                .into_iter()
                .map(|query| query.search)
                .collect::<Vec<_>>()
        };
        let pair = |title: &str, artist: &str| (title.to_string(), Some(artist.to_string()));
        assert_eq!(
            searches("1% Battery Girl (feat. ChiliChill)", "Sān-Z & HOYO-MiX"),
            [
                pair("1% Battery Girl (feat. ChiliChill)", "Sān-Z & HOYO-MiX"),
                pair("1% Battery Girl (feat. ChiliChill)", "Sān-Z"),
                pair("1% Battery Girl", "Sān-Z & HOYO-MiX"),
                pair("1% Battery Girl", "Sān-Z"),
            ]
        );
        assert_eq!(searches("Song", "Artist"), [pair("Song", "Artist")]);
    }

    #[test]
    fn lrclib_is_asked_for_the_title_alone_when_the_artist_is_credited_in_katakana() {
        let queries = lrclib_queries("Hotel California", "イーグルス");
        assert!(
            queries
                .iter()
                .any(|query| query.search == ("Hotel California".to_string(), None))
        );
        assert!(
            lrclib_queries("Hotel California", "Eagles")
                .iter()
                .all(|query| query.search.1.is_some())
        );
    }

    #[test]
    fn lrclib_is_asked_for_the_song_a_channel_put_into_a_title_with_its_artist() {
        let queries = lrclib_queries("秦 基博 - ひまわりの約束", "Unknown Channel");
        let asks = |title: &str, artist: &str| {
            queries.iter().any(|query| {
                query.search == (title.to_string(), Some(artist.to_string()))
                    && query.title == title
                    && query.artist == artist
                    && !query.edit
            })
        };
        assert!(asks("ひまわりの約束", "秦 基博"));
    }

    #[test]
    fn lrclib_is_asked_for_the_full_version_of_an_edit() {
        let queries = lrclib_queries("Pale Blue (TV Size)", "Kenshi Yonezu");
        assert!(queries.iter().any(|query| query.edit
            && query.title == "Pale Blue"
            && query.search == ("Pale Blue".to_string(), Some("Kenshi Yonezu".to_string()))));
        assert!(!queries[0].edit);
    }

    #[test]
    fn the_full_version_of_an_edit_is_any_exactly_named_track_at_least_as_long() {
        let synced = Some("[00:01.00] A line");
        let tracks = || {
            vec![
                lrclib_track("Pale Blue", "Kenshi Yonezu", Some(60.0), synced),
                lrclib_track("Pale Blue (Live)", "Kenshi Yonezu", Some(300.0), synced),
                lrclib_track("Pale Blue", "Someone Else", Some(300.0), synced),
                lrclib_track("Pale Blue", "Kenshi Yonezu", Some(260.0), synced),
                lrclib_track("Pale Blue", "Kenshi Yonezu", Some(290.0), synced),
            ]
        };
        let picked = pick_lrclib_lyrics(
            tracks(),
            "Pale Blue",
            "Kenshi Yonezu",
            Length::AtLeast(118_000),
        );
        assert_eq!(
            picked.map(|(candidate, _)| candidate.duration),
            Some(Some(260.0))
        );
    }

    #[test]
    fn a_track_by_another_artist_in_the_same_script_is_not_the_katakana_credited_song() {
        let hit = |artist: &str| candidate("Hotel California", artist, 391.0);
        assert!(!artist_conflicts(&hit("Eagles"), "イーグルス"));
        assert!(artist_conflicts(&hit("Gipsy Kings"), "eagles"));
        assert!(!artist_conflicts(&hit("Eagles"), "eagles"));
        assert!(artist_conflicts(&hit("花僮"), "米津玄師"));
        assert!(!artist_conflicts(
            &hit("Official胡子男dism"),
            "official髭男dism"
        ));
    }

    fn on_album(mut hit: Candidate, album: &str) -> Candidate {
        hit.album_name = Some(album.to_string());
        hit
    }

    #[test]
    fn a_single_named_like_the_song_stands_for_a_title_lrc_red_spells_differently() {
        for playing_ms in [208_547, 209_507, 210_000, 210_596, 211_000] {
            let hits = vec![
                (
                    on_album(
                        candidate("『暁の空に、輝ける誓い』", "Sān-Z, HOYO-MiX", 210.596),
                        "『暁の空に、輝ける誓い』 - Single",
                    ),
                    "japanese",
                ),
                (
                    on_album(
                        candidate(
                            "1% Low Battery Girl (feat. ChiliChill)",
                            "Sān-Z & HOYO-MiX",
                            208.547,
                        ),
                        "1% Battery Girl - Single",
                    ),
                    "single",
                ),
            ];

            let ranked = rank_matches(
                hits,
                "1% Battery Girl (feat. ChiliChill)",
                "Sān-Z & HOYO-MiX",
                Some(playing_ms),
            );

            assert_eq!(
                ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>(),
                ["single"],
                "playing length {playing_ms} ms"
            );
        }
    }

    #[test]
    fn only_a_single_vouches_for_the_title_not_an_album() {
        let on_single =
            |track: &str, album: &str| on_album(candidate(track, "AC/DC", 317.0), album);
        let title = canonical_title("Back In Black", &normalize("AC/DC"));

        assert_eq!(
            single_title_score(&on_single("Shoot to Thrill", "Back In Black"), &title),
            0
        );
        assert_eq!(
            single_title_score(
                &on_single("Back In Black", "Back In Black - Single"),
                &title
            ),
            2
        );
        assert_eq!(
            single_title_score(&on_single("Back In Black", "Black - Single"), &title),
            0
        );
        assert_eq!(
            single_title_score(
                &on_single("Back In Black", "Back In Black - SINGLE"),
                "back in black part two"
            ),
            0
        );
        assert_eq!(single_name("Back In Black - SINGLE"), Some("Back In Black"));
        assert_eq!(single_name("Single"), None);
        assert_eq!(single_name(" - Single"), Some(""));
    }

    #[test]
    fn a_single_vouches_for_its_song_not_for_the_other_recordings_on_it() {
        let on_single = |track: &str| {
            on_album(
                candidate(track, "Sān-Z & HOYO-MiX", 208.5),
                "1% Battery Girl - Single",
            )
        };
        let featured = "1 battery girl feat chilichill";
        let plain = "1 battery girl";

        assert_eq!(
            single_title_score(
                &on_single("1% Low Battery Girl (feat. ChiliChill)"),
                featured
            ),
            2
        );
        assert_eq!(
            single_title_score(&on_single("1% Low Battery Girl (feat. ChiliChill)"), plain),
            2
        );
        assert_eq!(
            single_title_score(&on_single("1% Low Battery Girl"), plain),
            2
        );
        assert_eq!(
            single_title_score(&on_single("1% Low Battery Girl"), featured),
            0
        );
        assert_eq!(single_title_score(&on_single("Dead Battery"), featured), 0);
        assert_eq!(single_title_score(&on_single("Dead Battery"), plain), 0);
        for other in [
            "1% Low Battery Girl (Instrumental)",
            "1% Low Battery Girl - Instrumental",
            "1% Low Battery Girl (feat. ChiliChill) [Remix]",
            "1% Low Battery Girl (Live)",
        ] {
            assert_eq!(
                single_title_score(&on_single(other), featured),
                0,
                "{other}"
            );
        }
    }

    #[test]
    fn a_b_side_on_the_single_is_not_the_song() {
        let hits = vec![(
            on_album(
                candidate("Dead Battery", "Sān-Z & HOYO-MiX", 208.0),
                "1% Battery Girl - Single",
            ),
            "b-side",
        )];

        assert!(
            rank_matches(
                hits,
                "1% Battery Girl (feat. ChiliChill)",
                "Sān-Z & HOYO-MiX",
                Some(208_547)
            )
            .is_empty()
        );
    }

    #[test]
    fn a_remastered_single_still_stands_for_its_song() {
        let hits = vec![
            (
                on_album(
                    candidate("『暁の空に、輝ける誓い』", "Sān-Z, HOYO-MiX", 208.6),
                    "『暁の空に、輝ける誓い』 - Single",
                ),
                "japanese",
            ),
            (
                on_album(
                    candidate(
                        "1% Low Battery Girl (Remastered) (feat. ChiliChill)",
                        "Sān-Z & HOYO-MiX",
                        208.547,
                    ),
                    "1% Battery Girl (Remastered) - Single",
                ),
                "single",
            ),
        ];

        let ranked = rank_matches(
            hits,
            "1% Battery Girl (Remastered) (feat. ChiliChill)",
            "Sān-Z & HOYO-MiX",
            Some(208_547),
        );

        assert_eq!(
            ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>(),
            ["single"]
        );
    }

    #[test]
    fn a_credit_in_another_script_does_not_make_another_song_a_transliteration() {
        let hits = vec![(
            candidate(
                "As the sugar cube floats, fleeting in time (feat. 阿兰·达瓦卓玛)",
                "Sān-Z, HOYO-MiX",
                209.507,
            ),
            "sugar cube",
        )];

        assert!(
            rank_matches(
                hits,
                "1% Battery Girl (feat. ChiliChill)",
                "Sān-Z & HOYO-MiX",
                Some(208_547)
            )
            .is_empty()
        );
    }

    #[test]
    fn a_title_in_another_script_needs_a_closer_length_than_a_matching_one() {
        let hits = vec![(candidate("ねっこ", "King Gnu", 239.729), "nekko")];

        assert!(rank_matches(hits.clone(), "AIZO", "King Gnu", Some(237_761)).is_empty());
        assert!(rank_matches(hits.clone(), "AIZO", "King Gnu", Some(239_200)).is_empty());
        assert_eq!(
            rank_matches(hits, "AIZO", "King Gnu", Some(239_650)).len(),
            1
        );
    }

    #[test]
    fn a_title_that_only_contains_the_playing_one_is_not_vouched_for_by_an_artist_in_another_script()
     {
        let hits = vec![(candidate("Lemon·柠檬气息", "花僮", 257.4), "chinese")];
        assert!(rank_matches(hits, "Lemon", "米津玄師", Some(256_000)).is_empty());

        let hits = vec![(candidate("Lemon", "Kenshi Yonezu", 255.8), "song")];
        assert_eq!(
            rank_matches(hits, "Lemon", "米津玄師", Some(256_000)).len(),
            1
        );
    }

    #[test]
    fn a_name_inside_another_name_or_a_track_title_is_not_the_artists_credit() {
        let spitting = candidate(
            "Spitting Off the Edge of the World (feat. Perfume Genius)",
            "Yeah Yeah Yeahs",
            258.0,
        );
        let multiple = candidate("Palloncini", "ATARDE, ゆず", 131.0);
        let both = candidate("打上花火", "DAOKO×米津玄師", 289.0);

        assert!(!credits_artist(&spitting, "perfume"));
        assert!(!credits_artist(
            &candidate("Song", "Perfume Genius", 1.0),
            "perfume"
        ));
        assert!(credits_artist(&multiple, "ゆず"));
        assert!(credits_artist(&both, "米津玄師"));
        assert!(credits_artist(
            &candidate("Song", "Perfume", 1.0),
            "perfume"
        ));
        assert!(!credits_artist(&candidate("Song", "Perfume", 1.0), ""));
    }

    #[test]
    fn an_edit_is_not_passed_off_by_a_song_that_only_features_the_artist() {
        let hits = vec![(
            candidate(
                "Spitting Off the Edge of the World (feat. Perfume Genius)",
                "Yeah Yeah Yeahs",
                258.0,
            ),
            "other",
        )];

        assert!(rank_edit_matches(hits, "ポリリズム", "Perfume", 100_000).is_empty());
    }

    #[test]
    fn accents_and_combining_marks_do_not_change_a_title() {
        assert_eq!(
            normalize("Con te partiro\u{300}"),
            normalize("Con te partirò")
        );
        assert_eq!(normalize("Con te partirò"), normalize("Con Te Partiro"));
        assert_eq!(normalize("Più Bella Cosa"), normalize("Piu' bella cosa"));
        assert_eq!(normalize("Felicita\u{300}"), "felicita");
        assert_eq!(normalize("は\u{309A}"), "ぱ");
        assert_eq!(
            normalize("ドライフラワー"),
            normalize("ト\u{3099}ライフラワー")
        );
        assert_eq!(normalize("ガ"), normalize("カ\u{3099}"));
        assert_eq!(normalize("う\u{3099}"), "ゔ");
        assert_eq!(normalize("あ\u{3099}"), "あ");
        assert_ne!(normalize("かな"), normalize("がな"));
    }

    fn lrclib_track(
        title: &str,
        artist: &str,
        duration: Option<f64>,
        lrc: Option<&str>,
    ) -> LrclibTrack {
        LrclibTrack {
            track_name: Some(title.to_string()),
            artist_name: Some(artist.to_string()),
            album_name: None,
            duration,
            synced_lyrics: lrc.map(str::to_string),
            lyrics_file: None,
            has_word_sync: false,
        }
    }

    const LRC: &str = "[ar:King Gnu]\n[00:01.50] First line\n[00:04.00][00:10.50]Chorus <00:04.50>line\n[00:07.00]\n[00:09.10] Last line";

    #[test]
    fn lrc_lines_are_timed_to_where_the_next_one_starts() {
        let lyrics = parse_lrc(LRC, Some(12.0)).unwrap();
        let timed = lyrics
            .lines
            .iter()
            .map(|line| {
                (
                    line.start_ms,
                    line.end_ms,
                    line.text.segments[0].text.as_str(),
                )
            })
            .collect::<Vec<_>>();

        assert_eq!(
            timed,
            [
                (1_500, 4_000, "First line"),
                (4_000, 7_000, "Chorus line"),
                (9_100, 10_500, "Last line"),
                (10_500, 12_000, "Chorus line"),
            ]
        );
        assert!(!lyrics.is_word_timed());
    }

    #[test]
    fn lrc_without_text_has_no_lyrics() {
        assert!(parse_lrc("[ar:Someone]\n[00:01.00]\n", None).is_none());
        assert!(parse_lrc("just words", None).is_none());
    }

    #[test]
    fn a_lyricsfile_times_its_words_and_ends_each_where_the_next_starts() {
        let lyrics = parse_lyricsfile(
            "version: '1.0'\nlines:\n- text: 'Only love never hesitates'\n  start_ms: 1000\n  end_ms: 4000\n  words:\n  - text: 'Only '\n    start_ms: 1000\n  - text: 'love '\n    start_ms: 1500\n  - text: 'never '\n    start_ms: 2000\n  - text: hesitates\n    start_ms: 2500\n",
        )
        .unwrap();

        assert!(lyrics.is_word_timed());
        let line = &lyrics.lines[0];
        assert_eq!((line.start_ms, line.end_ms), (1_000, 4_000));
        let segments = &line.text.segments;
        assert_eq!(segments.len(), 4);
        assert_eq!((segments[0].start_ms, segments[0].end_ms), (1_000, 1_500));
        assert_eq!((segments[3].start_ms, segments[3].end_ms), (2_500, 4_000));
        assert_eq!(
            segments
                .iter()
                .map(|segment| segment.text.as_str())
                .collect::<String>(),
            "Only love never hesitates"
        );
    }

    #[test]
    fn a_lyricsfile_without_word_timing_is_read_line_by_line() {
        let lyrics =
            parse_lyricsfile("version: '1.0'\nlines:\n- text: 'A line'\n  start_ms: 1000\n- text: 'Another'\n  start_ms: 3000\n")
                .unwrap();

        assert!(!lyrics.is_word_timed());
        assert_eq!(lyrics.lines[0].end_ms, 3_000);
        assert_eq!(lyrics.lines[0].text.segments[0].text, "A line");
        assert_eq!(lyrics.lines[1].text.segments[0].text, "Another");
    }

    #[test]
    fn a_lyricsfile_of_a_version_this_app_does_not_know_is_not_read() {
        assert!(
            parse_lyricsfile("version: '2.0'\nlines:\n- text: 'A line'\n  start_ms: 0\n").is_none()
        );
        assert!(parse_lyricsfile("lines: []").is_none());
        assert!(parse_lyricsfile("not a lyricsfile").is_none());
    }

    #[test]
    fn lrclib_prefers_a_word_synced_record_of_the_same_recording() {
        let lrc = "[00:01.00] You and me\n[00:03.00] We got an understanding";
        let lyricsfile = "version: '1.0'\nlines:\n- text: 'You and me'\n  start_ms: 1000\n  end_ms: 3000\n  words:\n  - text: 'You '\n    start_ms: 1000\n  - text: me\n    start_ms: 2000\n- text: 'We got an understanding'\n  start_ms: 3000\n  end_ms: 5000\n  words:\n  - text: 'We '\n    start_ms: 3000\n  - text: 'got '\n    start_ms: 3400\n  - text: 'an '\n    start_ms: 3800\n  - text: understanding\n    start_ms: 4200\n";
        let mut word_synced = lrclib_track("Starting From Zero", "Justice", Some(191.0), Some(lrc));
        word_synced.lyrics_file = Some(lyricsfile.to_string());
        word_synced.has_word_sync = true;
        let line_synced = lrclib_track("Starting From Zero", "Justice", Some(190.0), Some(lrc));

        let (_, lyrics) = pick_lrclib_lyrics(
            vec![line_synced, word_synced],
            "Starting From Zero",
            "Justice",
            Length::Exactly(190_000),
        )
        .unwrap();

        assert!(lyrics.is_word_timed());
    }

    #[test]
    fn a_soundtrack_label_does_not_stop_a_unison_match() {
        let entries = vec![unison_entry(
            12793,
            "Flower In A Hurricane [from GTAVI] (feat. King Gizzard & the Lizard Wizard)",
            "Justice, Tame Impala, SZA, Grand Theft Auto VI",
            "Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [from GTAVI]",
            225.0,
            "richsync",
        )];

        let picked = pick_unison_entries(
            entries,
            "Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & The Lizard Wizard)",
            "Justice",
            Length::Exactly(224_000),
        );

        assert_eq!(
            picked.iter().map(|(_, entry)| entry.id).collect::<Vec<_>>(),
            [12793]
        );
    }

    #[test]
    fn lrclib_lyrics_are_taken_for_the_same_recording_only() {
        let pick = |tracks: Vec<LrclibTrack>, duration_ms| {
            pick_lrclib_lyrics(tracks, "AIZO", "King Gnu", Length::Exactly(duration_ms))
                .map(|(candidate, _)| candidate.duration)
        };
        let synced = Some("[00:01.00] A line");
        let tracks = || {
            vec![
                lrclib_track("AIZO", "King Gnu", Some(215.8), synced),
                lrclib_track("AIZO", "Danie Green", Some(237.9), synced),
                lrclib_track("ねっこ", "King Gnu", Some(237.9), synced),
                lrclib_track("AIZO", "King Gnu", Some(237.9), None),
                lrclib_track("AIZO", "King Gnu", None, synced),
            ]
        };

        assert_eq!(pick(tracks(), 237_761), None);

        let mut with_match = tracks();
        with_match.push(lrclib_track("AIZO", "King Gnu", Some(239.5), synced));
        with_match.push(lrclib_track("aizo", "king gnu", Some(238.0), synced));
        assert_eq!(pick(with_match, 237_761), Some(Some(238.0)));
    }

    #[test]
    fn a_release_label_does_not_stop_an_lrclib_match() {
        let tracks = vec![lrclib_track(
            "Hotel California",
            "Eagles",
            Some(391.0),
            Some("[00:01.00] On a dark desert highway"),
        )];

        assert!(
            pick_lrclib_lyrics(
                tracks,
                "Hotel California (2013 Remaster)",
                "Eagles",
                Length::Exactly(391_500)
            )
            .is_some()
        );
    }

    #[test]
    fn a_release_label_does_not_stop_a_unison_match() {
        let entries = vec![unison_entry(
            11,
            "Hotel California",
            "Eagles",
            "Hotel California",
            391.0,
            "richsync",
        )];
        let picked = pick_unison_entries(
            entries,
            "Hotel California (2013 Remaster)",
            "Eagles",
            Length::Exactly(391_500),
        );
        assert_eq!(picked.len(), 1);
        let entries = vec![unison_entry(
            12,
            "Hotel California (2013 Remaster)",
            "Eagles",
            "Hotel California (2013 Remaster)",
            391.0,
            "richsync",
        )];
        let picked = pick_unison_entries(
            entries,
            "Hotel California",
            "Eagles",
            Length::Exactly(391_000),
        );
        assert_eq!(picked.len(), 1);
    }

    #[test]
    fn a_title_with_its_credits_in_another_order_is_the_same_song() {
        let hits = vec![
            (
                candidate(
                    "Just the Two of Us (feat. Bill Withers) [Edit]",
                    "Grover Washington, Jr.",
                    237.493,
                ),
                "edit",
            ),
            (
                candidate("Just the Two of Us", "Grover Washington, Jr.", 443.773),
                "album version",
            ),
        ];

        let playing = "Just the Two of Us (Edit) (feat. Bill Withers)";
        let known = rank_matches(
            hits.clone(),
            playing,
            "Grover Washington, Jr.",
            Some(237_381),
        );
        assert_eq!(known.iter().map(|hit| hit.1).collect::<Vec<_>>(), ["edit"]);

        let unknown = rank_matches(hits, playing, "Grover Washington, Jr.", None);
        assert_eq!(unknown[0].1, "edit");
    }

    #[test]
    fn the_marker_of_a_shortened_edit_is_stripped_from_its_title() {
        let expected = Some("The Cruel Angel's Thesis".to_string());
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis <TV. Size Version>"),
            expected
        );
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis (TV Size)"),
            expected
        );
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis [Short Ver.]"),
            expected
        );
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis - TV Size"),
            expected
        );
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis – TV Size"),
            expected
        );
        assert_eq!(
            strip_edit_marker("The Cruel Angel's Thesis — TV Size"),
            expected
        );
        assert_eq!(
            strip_edit_marker("My Song - Remix – TV Size"),
            Some("My Song - Remix".to_string())
        );
        assert_eq!(strip_edit_marker("The Cruel Angel's Thesis"), None);
        assert_eq!(strip_edit_marker("Song (Live)"), None);
        assert_eq!(strip_edit_marker("(TV Size)"), None);
    }

    #[test]
    fn a_song_credited_to_the_artist_in_another_script_is_kept_and_its_covers_are_not() {
        let hits = vec![
            (candidate("IRIS OUT", "米津玄师", 151.573), "official"),
            (candidate("IRIS OUT", "Trickle", 146.694), "other length"),
            (
                candidate("IRIS OUT (Reze ver.cover)", "CODE:D 6TH", 153.205),
                "cover",
            ),
            (
                candidate("Out of Control", "LEE GI KWANG", 203.307),
                "unrelated",
            ),
        ];

        let ranked = rank_matches(hits, "IRIS OUT", "Kenshi Yonezu", Some(153_181));

        let order = ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>();
        assert_eq!(order, ["official"]);
    }

    #[test]
    fn an_edit_is_matched_with_a_full_version_that_is_at_least_as_long() {
        let full = candidate("残酷な天使のテーゼ", "Yoko Takahashi", 245.9);
        let shorter = candidate("残酷な天使のテーゼ", "Yoko Takahashi", 60.0);
        let other_artist = candidate("残酷な天使のテーゼ", "Someone Else", 245.9);
        let hits = vec![
            (full, "full"),
            (shorter, "shorter"),
            (other_artist, "other"),
        ];

        let ranked = rank_edit_matches(hits, "The Cruel Angel's Thesis", "Yoko Takahashi", 93_200);

        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].1, "full");
    }

    #[test]
    fn an_edit_does_not_take_another_song_of_the_artist_in_another_script() {
        let hits = vec![
            (candidate("KICK BACK", "Kenshi Yonezu", 193.5), "kick back"),
            (candidate("感電", "Kenshi Yonezu", 264.5), "another song"),
        ];

        assert!(rank_edit_matches(hits, "IRIS OUT", "Kenshi Yonezu", 93_000).is_empty());
    }

    #[test]
    fn an_edit_with_the_same_title_is_matched_wherever_lrc_red_lists_it() {
        let hits = vec![
            (candidate("Different Tune", "Artist", 200.0), "other"),
            (candidate("Song", "Artist", 200.0), "full"),
        ];

        let ranked = rank_edit_matches(hits, "Song", "Artist", 90_000);

        assert_eq!(ranked.iter().map(|hit| hit.1).collect::<Vec<_>>(), ["full"]);
    }

    #[test]
    fn an_edit_prefers_the_full_version_to_a_recording_shorter_than_itself() {
        let hits = vec![
            (candidate("Song", "Artist", 91.0), "slightly shorter"),
            (candidate("Song", "Artist", 245.9), "full"),
        ];

        let ranked = rank_edit_matches(hits, "Song", "Artist", 93_200);

        assert_eq!(ranked.iter().map(|hit| hit.1).collect::<Vec<_>>(), ["full"]);
    }

    #[test]
    fn release_labels_and_feature_credits_are_stripped_from_a_title() {
        for (title, base) in [
            ("Hotel California - Remastered 2011", "Hotel California"),
            ("Hotel California (2013 Remaster)", "Hotel California"),
            ("Despacito ft. Daddy Yankee", "Despacito"),
            ("Uptown Funk (feat. Bruno Mars) - Radio Edit", "Uptown Funk"),
            ("Song [Deluxe] (feat. X)", "Song"),
        ] {
            assert_eq!(base_title(title).as_deref(), Some(base), "{title}");
        }
        for title in [
            "Song",
            "Song (Cover)",
            "Song (Monologue)",
            "Song - Kimono",
            "Song - Live",
            "(feat. X)",
            "Remastered",
        ] {
            assert_eq!(base_title(title), None, "{title}");
        }
    }

    #[test]
    fn an_artist_and_title_in_one_title_are_asked_both_ways_round() {
        assert_eq!(
            dash_title_queries("Matt Dusk - Charlie's Inferno - 60's Version"),
            vec![
                (
                    "Charlie's Inferno - 60's Version".to_string(),
                    "Matt Dusk".to_string()
                ),
                (
                    "Matt Dusk".to_string(),
                    "Charlie's Inferno - 60's Version".to_string()
                ),
            ]
        );
        assert!(dash_title_queries("Song").is_empty());
        assert!(dash_title_queries("Self-Aware").is_empty());
    }

    #[test]
    fn a_split_title_needs_a_known_length() {
        assert!(fallback_queries("Love - Hate", "Someone", None).is_empty());
        assert_eq!(
            fallback_queries("Love - Hate", "Someone", Some(200_000)).len(),
            2
        );
    }

    fn lrc_red_hit(isrc: &str, title: &str) -> LrcRedHit {
        LrcRedHit {
            isrc: isrc.to_string(),
            title: Some(title.to_string()),
            artist: None,
            album: None,
            duration: None,
        }
    }

    #[test]
    fn lrc_red_hits_of_both_queries_are_merged_without_repeats() {
        let merged = merge_lrc_red_hits(
            vec![lrc_red_hit("A", "Song"), lrc_red_hit("B", "Song (Live)")],
            vec![lrc_red_hit("C", "Other"), lrc_red_hit("A", "Song")],
        );

        let isrcs = merged
            .iter()
            .map(|hit| hit.isrc.as_str())
            .collect::<Vec<_>>();
        assert_eq!(isrcs, ["A", "B", "C"]);
    }

    #[test]
    fn primary_artist_is_the_first_credited_artist() {
        assert_eq!(
            primary_artist("Gorillaz & Del the Funky Homosapien"),
            Some("Gorillaz")
        );
        assert_eq!(primary_artist("Drake, Future"), Some("Drake"));
        assert_eq!(primary_artist("Ravyn Lenae feat. Rex"), Some("Ravyn Lenae"));
        assert_eq!(primary_artist("Gorillaz"), None);
        assert_eq!(primary_artist("Simon&Garfunkel"), None);
    }

    #[test]
    fn a_dual_script_title_splits_into_searchable_halves() {
        assert_eq!(
            title_halves("クスシキ - KUSUSHIKI"),
            ["クスシキ", "KUSUSHIKI"]
        );
        assert_eq!(
            title_halves("革命道中 – On The Way"),
            ["革命道中", "On The Way"]
        );
        assert_eq!(
            title_halves("革命道中 — On The Way"),
            ["革命道中", "On The Way"]
        );
        assert!(title_halves("KICK BACK -ANIME edit").is_empty());
        assert!(title_halves("JANE DOE").is_empty());
        assert_eq!(title_halves(" - KUSUSHIKI"), ["KUSUSHIKI"]);
        assert_eq!(title_halves("A - B - C"), ["A - B", "C"]);
    }

    #[test]
    fn merged_text_hits_skip_recordings_already_known() {
        let matched = vec![(candidate("Song", "Artist", 200.0), "A".to_string())];
        let hits = vec![lrc_red_hit("A", "Song"), lrc_red_hit("B", "Song (Live)")];

        let merged = merge_text_hits(matched, hits);

        let isrcs = merged
            .iter()
            .map(|(_, isrc)| isrc.as_str())
            .collect::<Vec<_>>();
        assert_eq!(isrcs, ["A", "B"]);
    }

    #[test]
    fn the_official_duet_beats_a_cover_the_joined_search_misses() {
        let cover = candidate("JANE DOE", "vally.exe", 234.44);

        assert!(!has_exact_title(
            &[(cover.clone(), "cover".to_string())],
            "JANE DOE",
            "Kenshi Yonezu & Hikaru Utada",
            Some(236_000),
        ));

        let ranked = rank_matches(
            vec![
                (cover, "cover".to_string()),
                (
                    candidate("JANE DOE", "米津玄師, Utada", 235.947),
                    "official".to_string(),
                ),
            ],
            "JANE DOE",
            "Kenshi Yonezu & Hikaru Utada",
            Some(236_000),
        );

        assert_eq!(
            ranked.iter().map(|(_, id)| id.as_str()).collect::<Vec<_>>(),
            ["official"]
        );
    }

    #[test]
    fn a_dual_script_title_prefers_the_half_matching_recording() {
        let hits = vec![
            (
                candidate("KUSUSHIKI", "Mrs. GREEN APPLE", 189.427),
                "official",
            ),
            (candidate("Kusushiki", "Olwen Mari", 91.698), "cover"),
            (
                candidate("Inferno", "Mrs. GREEN APPLE", 212.547),
                "other song",
            ),
        ];
        assert!(!has_exact_title(
            &hits
                .iter()
                .map(|(candidate, id)| (candidate.clone(), id.to_string()))
                .collect::<Vec<_>>(),
            "クスシキ - KUSUSHIKI",
            "Mrs. GREEN APPLE",
            Some(189_000),
        ));

        let ranked = rank_matches(
            hits,
            "クスシキ - KUSUSHIKI",
            "Mrs. GREEN APPLE",
            Some(189_000),
        );

        assert_eq!(
            ranked.iter().map(|(_, id)| *id).collect::<Vec<_>>(),
            ["official"]
        );
    }

    fn run<T>(future: impl Future<Output = T>) -> T {
        tauri::async_runtime::block_on(future)
    }

    #[test]
    fn a_provider_that_stalls_ends_in_a_timeout_error_not_a_miss() {
        let stalled = within_deadline("lrc.red", Duration::from_millis(30), async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok(None)
        });
        assert_eq!(run(stalled).err().as_deref(), Some("lrc.red: timed out"));

        let quick = within_deadline("lrc.red", Duration::from_secs(5), async { Ok(None) });
        assert!(matches!(run(quick), Ok(None)));
    }

    #[test]
    fn the_deadline_covers_every_request_a_lookup_makes() {
        let slow = within_deadline("lrc.red", Duration::from_millis(30), async {
            for _ in 0..3 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Ok(None)
        });
        assert!(run(slow).is_err());
    }

    fn ranked(keys: &[u32]) -> Vec<(Candidate, u32)> {
        keys.iter()
            .map(|key| (candidate("Song", "Artist", 200.0), *key))
            .collect()
    }

    #[test]
    fn a_failing_candidate_does_not_stop_the_next_one() {
        let found = run(first_found(ranked(&[1, 2, 3]), |key| async move {
            match key {
                1 => Err("lrc.red lyrics: 500 Internal Server Error".to_string()),
                2 => Ok(Some("lyrics")),
                _ => panic!("candidate {key} must not be tried after a hit"),
            }
        }));
        assert_eq!(
            found.unwrap().map(|(_, key, lyrics)| (key, lyrics)),
            Some((2, "lyrics"))
        );
    }

    #[test]
    fn a_candidate_error_surfaces_only_when_no_candidate_has_lyrics() {
        let failed = run(first_found(ranked(&[1, 2]), |key| async move {
            if key == 1 {
                Err::<Option<&str>, _>("500".to_string())
            } else {
                Ok(None)
            }
        }));
        assert_eq!(failed.map(|found| found.is_some()), Err("500".to_string()));

        let missing = run(first_found(ranked(&[1, 2]), |_| async {
            Ok::<Option<&str>, String>(None)
        }));
        assert_eq!(missing.map(|found| found.is_some()), Ok(false));
    }

    const SYNCED_SONG: &str = r#"{"id":"AUDJ02102297","lyrics":{"lines":[
        {"words":[[{"text":"Some","begin":15.816,"end":16.345},{"text":"one","begin":16.345,"end":16.776}],
            [{"text":"said","begin":16.776,"end":17.296}],
            [{"text":"they","begin":17.296,"end":17.641}],
            [{"text":"left","begin":17.641,"end":18.063}],
            [{"text":"to","begin":18.063,"end":18.38},{"text":"geth","begin":18.38,"end":18.936},{"text":"er","begin":18.936,"end":19.662}]],
         "text":"Someone said they left together","timed":true},
        {"words":[[{"text":"I","begin":19.675,"end":20.129}],
            [{"text":"ran","begin":20.129,"end":20.599}],
            [{"text":"her","begin":22.695,"end":22.715}]],
         "text":"I ran her","timed":true},
        {"words":[],"text":"An untimed line","timed":false}]}}"#;

    #[test]
    fn synced_lines_come_out_in_time_order() {
        let song = serde_json::from_str::<LrcRedSong>(
            r#"{"lyrics":{"lines":[
                {"words":[[{"text":"late","begin":30.0,"end":31.0}],[{"text":"line","begin":31.0,"end":32.0}]]},
                {"words":[[{"text":"early","begin":2.0,"end":3.0}],[{"text":"line","begin":3.0,"end":4.0}]]}]}}"#,
        )
        .unwrap();

        let starts = song_to_lyrics(&song)
            .unwrap()
            .lines
            .iter()
            .map(|line| line.start_ms)
            .collect::<Vec<_>>();

        assert_eq!(starts, [2_000, 30_000]);
    }

    #[test]
    fn a_synced_song_becomes_lines_of_timed_words() {
        let song = serde_json::from_str::<LrcRedSong>(SYNCED_SONG).unwrap();

        let lyrics = song_to_lyrics(&song).unwrap();

        assert!(lyrics.is_word_timed());
        assert_eq!(lyrics.lines.len(), 2);
        let first = &lyrics.lines[0];
        assert_eq!((first.start_ms, first.end_ms), (15_816, 19_662));
        let words = first
            .text
            .segments
            .iter()
            .map(|segment| segment.text.as_str())
            .collect::<Vec<_>>();
        assert_eq!(words, ["Someone ", "said ", "they ", "left ", "together"]);
        assert_eq!(
            first.text.segments[0],
            Segment {
                start_ms: 15_816,
                end_ms: 16_776,
                text: "Someone ".to_string(),
            }
        );
    }

    #[test]
    fn a_synced_song_without_timed_lines_has_no_lyrics() {
        let untimed =
            serde_json::from_str::<LrcRedSong>(r#"{"lyrics":{"lines":[{"words":[]}]}}"#).unwrap();
        assert!(song_to_lyrics(&untimed).is_none());

        let empty = serde_json::from_str::<LrcRedSong>("{}").unwrap();
        assert!(song_to_lyrics(&empty).is_none());
    }

    #[test]
    fn the_result_tells_whether_words_are_timed() {
        let ttml = r#"<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="1" end="2">Line only</p></div></body></tt>"#;
        let result = build_result(
            candidate("Song", "Artist", 200.4),
            ttml::parse(ttml).unwrap(),
            "lrc.red",
        );

        assert!(!result.word_timed);
        assert_eq!(result.source, "lrc.red");
        assert_eq!(result.duration, Some(200));
        assert_eq!(result.track_name, "Song");
    }

    #[test]
    fn builds_escaped_request_urls() {
        let url = request_url(
            "test",
            "https://lrc.red/match.json",
            &[("title", "Rock & Roll #1"), ("artist", "AC/DC")],
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "https://lrc.red/match.json?title=Rock+%26+Roll+%231&artist=AC%2FDC"
        );
        assert_eq!(
            lrc_red_song_url("test", &["../x?y", "sync"])
                .unwrap()
                .as_str(),
            "https://lrc.red/s/..%2Fx%3Fy/sync"
        );
    }

    #[test]
    fn text_that_normalizes_to_nothing_matches_no_title_or_artist() {
        assert_eq!(score(Some("\u{266a}"), "clint eastwood"), 0);
        assert_eq!(score(Some(""), "gorillaz"), 0);
        assert_eq!(score(Some("Gorillaz"), "gorillaz"), 4);
    }

    #[test]
    fn a_huge_lrc_minute_value_saturates_instead_of_overflowing() {
        assert_eq!(parse_lrc_stamp("99999999999999999:00"), Some(u64::MAX));
        assert_eq!(parse_lrc_stamp("01:23.45"), Some(83_450));
        let lyrics = parse_lrc("[99999999999999999:00] x", None).unwrap();
        assert_eq!(lyrics.lines[0].start_ms, u64::MAX);
        assert_eq!(lyrics.lines[0].end_ms, u64::MAX);
    }

    #[test]
    fn a_rate_limit_is_the_http_status_not_a_number_in_a_url() {
        let limited = status_error("Unison lyrics", reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert!(is_rate_limited(&limited));
        assert!(!is_rate_limited(&provider_error(
            "Unison lyrics",
            "error sending request for url (https://unison.betterlyrics.org/lyrics/14290)",
        )));
        assert!(!is_rate_limited(&provider_error(
            "LRCLIB search",
            "error decoding response body for url (https://lrclib.net/api/search?q=429)",
        )));
    }

    fn unison_entry(
        id: u64,
        song: &str,
        artist: &str,
        album: &str,
        duration: f64,
        sync_type: &str,
    ) -> UnisonEntry {
        UnisonEntry {
            id,
            song: Some(song.to_string()),
            artist: Some(artist.to_string()),
            album: Some(album.to_string()),
            duration: Some(duration),
            format: Some(
                if sync_type == "plain" {
                    "plain"
                } else {
                    "ttml"
                }
                .to_string(),
            ),
            sync_type: Some(sync_type.to_string()),
            lyrics: None,
        }
    }

    #[test]
    fn unison_lists_the_song_under_its_recordings_title_and_the_albums() {
        let entries = vec![
            unison_entry(
                15592,
                "1% Low Battery Girl",
                "Sān-Z",
                "1% Low Battery Girl",
                199.0,
                "richsync",
            ),
            unison_entry(
                14117,
                "1% Low Battery Girl (feat. ChiliChill)",
                "Sān-Z, HOYO-MiX",
                "1% Battery Girl",
                209.0,
                "richsync",
            ),
            unison_entry(1, "LEMONADE", "aespa", "LEMONADE", 209.0, "richsync"),
            unison_entry(
                2,
                "1% Battery Girl",
                "Sān-Z, HOYO-MiX",
                "1% Battery Girl",
                209.0,
                "plain",
            ),
        ];
        let picked = pick_unison_entries(
            entries,
            "1% Battery Girl (feat. ChiliChill)",
            "Sān-Z & HOYO-MiX",
            Length::Exactly(210_400),
        );
        assert_eq!(
            picked.iter().map(|(_, entry)| entry.id).collect::<Vec<_>>(),
            [14117]
        );
    }

    #[test]
    fn unison_hits_of_another_artist_or_length_are_not_the_song() {
        let song = |id, artist: &str, duration| {
            unison_entry(id, "Albachiara", artist, "Albachiara", duration, "richsync")
        };
        let picked = pick_unison_entries(
            vec![
                song(1, "Vasco Rossi", 210.0),
                song(2, "Mauro Martins", 210.0),
                song(3, "Vasco Rossi", 240.0),
            ],
            "Albachiara",
            "Vasco Rossi",
            Length::Exactly(210_300),
        );
        assert_eq!(
            picked.iter().map(|(_, entry)| entry.id).collect::<Vec<_>>(),
            [1]
        );
        assert!(
            pick_unison_entries(
                vec![song(1, "Vasco Rossi", 213.0)],
                "Albachiara",
                "Vasco Rossi",
                Length::Exactly(210_300),
            )
            .is_empty()
        );
    }

    #[test]
    fn a_unison_full_version_stands_in_for_a_tv_size() {
        let entries = vec![unison_entry(
            7, "Gurenge", "LiSA", "Gurenge", 239.0, "linesync",
        )];
        let picked = pick_unison_entries(entries, "Gurenge", "LiSA", Length::AtLeast(90_000));
        assert_eq!(picked.len(), 1);
    }

    #[test]
    fn unison_lyrics_in_other_words_replace_a_hit_that_only_shares_the_length() {
        let japanese = lyrics_of(
            "『暁の空に、輝ける誓い』",
            "Sān-Z, HOYO-MiX",
            "空の果て 燃える星よ",
        );
        let english = lyrics_of(
            "1% Low Battery Girl (feat. ChiliChill)",
            "Sān-Z, HOYO-MiX",
            "Three, two, one, wake up",
        );
        assert!(unison_beats(&japanese, &english, "Sān-Z & HOYO-MiX"));
        let red = lyrics_of(
            "1% Low Battery Girl (feat. ChiliChill)",
            "Sān-Z & HOYO-MiX",
            "Three, two, one, wake up",
        );
        assert!(!unison_beats(&red, &english, "Sān-Z & HOYO-MiX"));
        let stranger = lyrics_of("1% Battery Girl", "Mauro Martins", "Another song");
        assert!(!unison_beats(&japanese, &stranger, "Sān-Z & HOYO-MiX"));
    }

    #[test]
    fn unison_words_are_shown_unless_lrclib_has_other_lyrics_of_the_song() {
        let (title, artist) = ("Unravel", "TK from Ling tosite sigure");
        let japanese = lyrics_of("Unravel", artist, "教えて 教えてよ その仕組みを");
        let hangul = lyrics_of("Unravel", artist, "오시에테 오시에테요 소노 시쿠미오");
        let same = lyrics_of("Unravel", artist, "教えて 教えてよ その仕組みを");
        assert_eq!(
            better_alternative(Some(&hangul), Some(&japanese), title, artist),
            Some(Alternative::Lrclib)
        );
        assert_eq!(
            better_alternative(Some(&same), Some(&japanese), title, artist),
            Some(Alternative::Unison)
        );
        let stranger = lyrics_of("Other", "Someone", "Another song entirely");
        assert_eq!(
            better_alternative(Some(&hangul), Some(&stranger), title, artist),
            Some(Alternative::Unison)
        );
        assert_eq!(
            better_alternative(None, Some(&japanese), title, artist),
            Some(Alternative::Lrclib)
        );
        assert_eq!(better_alternative(None, None, title, artist), None);
    }

    #[test]
    fn a_failed_provider_is_retried_unless_the_other_found_the_song() {
        let song = || Ok(Some(result_of("Song", "Artist")));
        let down = || Err("Unison: down".to_string());
        assert!(matches!(
            pick_alternative(down(), song(), "Song", "Artist"),
            Ok(Some(_))
        ));
        assert!(matches!(
            pick_alternative(song(), down(), "Song", "Artist"),
            Ok(Some(_))
        ));
        assert!(pick_alternative(down(), Ok(None), "Song", "Artist").is_err());
        assert!(pick_alternative(Ok(None), down(), "Song", "Artist").is_err());
        assert!(matches!(
            pick_alternative(Ok(None), Ok(None), "Song", "Artist"),
            Ok(None)
        ));
    }

    #[test]
    fn unison_word_timed_ttml_parses_with_minute_stamps() {
        let ttml = r#"<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word"><head/><body dur="3:28.547"><div>
          <p begin="0:10.568" end="0:17.305" itunes:key="L1"><span begin="0:10.568" end="0:12.692">(Oh-oh,</span> <span begin="0:13.201" end="0:15.428">oh-oh,</span> <span begin="0:15.821" end="0:17.305">oh-oh)</span></p>
          <p begin="1:18.316" end="1:20.733" itunes:key="L2"><span begin="1:18.316" end="1:19.253">Three,</span> <span begin="1:19.584" end="1:20.733">two</span></p>
        </div></body></tt>"#;
        let lyrics = ttml::parse(ttml).expect("lyrics");
        assert_eq!(lyrics.lines.len(), 2);
        assert!(lyrics.is_word_timed());
        assert_eq!(lyrics.lines[0].start_ms, 10_568);
        assert_eq!(lyrics.lines[1].start_ms, 78_316);
    }

    #[test]
    fn a_unison_reply_is_read_with_or_without_lyrics() {
        let hit = r#"{"success":true,"data":[{"id":14117,"videoId":"x","song":"S","artist":"A","album":null,"duration":209,"format":"ttml","language":"en","syncType":"richsync","score":6}]}"#;
        let reply = serde_json::from_str::<UnisonReply<Vec<UnisonEntry>>>(hit).unwrap();
        let entries = reply.data.unwrap();
        assert!(entries[0].is_timed() && entries[0].lyrics.is_none());
        let plain = r#"{"success":true,"data":{"id":1,"format":"plain","syncType":"plain","lyrics":"words"}}"#;
        let entry = serde_json::from_str::<UnisonReply<UnisonEntry>>(plain)
            .unwrap()
            .data
            .unwrap();
        assert!(!entry.is_timed());
    }

    #[test]
    fn a_track_that_credits_a_guest_is_the_song_a_player_names_without_the_credit() {
        let entry = unison_entry(
            14117,
            "1% Low Battery Girl (feat. ChiliChill)",
            "Sān-Z, HOYO-MiX",
            "1% Battery Girl",
            209.0,
            "richsync",
        );
        let picked = pick_unison_entries(
            vec![entry],
            "1% Battery Girl",
            "Sān-Z, HOYO-MiX",
            Length::Exactly(209_000),
        );
        assert_eq!(picked.len(), 1);
        let other = candidate("Moonlight (feat. Someone)", "Sān-Z", 209.0);
        assert_eq!(track_title_score(&other, "1 battery girl", "san z"), 0);
        assert_eq!(track_title_score(&other, "moonlight", "san z"), 4);
    }

    #[test]
    fn unison_takes_no_other_song_of_the_artist_for_a_title_in_another_script() {
        let entries = || {
            vec![unison_entry(
                9,
                "Las de la Intuición",
                "Shakira",
                "Las de la Intuición",
                220.0,
                "richsync",
            )]
        };
        let (title, artist) = ("ヒップス・ドント・ライ", "Shakira");
        assert!(pick_unison_entries(entries(), title, artist, Length::Exactly(220_000)).is_empty());
        assert!(pick_unison_entries(entries(), title, artist, Length::AtLeast(100_000)).is_empty());
    }

    #[test]
    fn unison_takes_no_other_recording_whose_title_only_contains_the_songs() {
        let entries = || {
            vec![unison_entry(
                5,
                "Despacito 緩緩 (Mandarin Version) (feat. JJ Lin)",
                "Luis Fonsi",
                "Despacito",
                229.0,
                "richsync",
            )]
        };
        assert!(
            pick_unison_entries(
                entries(),
                "Despacito",
                "Luis Fonsi & Daddy Yankee",
                Length::Exactly(229_387),
            )
            .is_empty()
        );
    }

    fn lrc_stamp(minutes: u64, seconds: u64, centis: u64) -> String {
        format!("{minutes:02}:{seconds:02}.{centis:02}")
    }

    proptest! {
        #[test]
        fn generated_lrc_stamps_read_as_their_minutes_and_seconds(
            minutes in 0u64..=999,
            seconds in 0u64..=59,
            centis in 0u64..=99,
        ) {
            prop_assert_eq!(
                parse_lrc_stamp(&lrc_stamp(minutes, seconds, centis)),
                Some(minutes * 60_000 + seconds * 1_000 + centis * 10)
            );
        }

        #[test]
        fn enhanced_lrc_word_stamps_are_removed_between_words(
            words in prop::collection::vec("[A-Za-z]{1,10}", 1..=10),
        ) {
            let enhanced = words
                .iter()
                .enumerate()
                .map(|(index, word)| format!("<{}>{word}", lrc_stamp(0, index as u64, 0)))
                .collect::<Vec<_>>()
                .join(" ");
            prop_assert_eq!(strip_lrc_word_stamps(&enhanced), words.join(" "));
        }

        #[test]
        fn arbitrary_text_never_produces_a_broken_lyrics_timeline(text in any::<String>()) {
            if let Some(lyrics) = parse_lrc(&text, None) {
                prop_assert!(!lyrics.lines.is_empty());
                for line in &lyrics.lines {
                    prop_assert!(line.start_ms <= line.end_ms);
                    prop_assert_eq!(line.text.segments.len(), 1);
                    let segment = &line.text.segments[0];
                    prop_assert_eq!(
                        (segment.start_ms, segment.end_ms),
                        (line.start_ms, line.end_ms)
                    );
                    prop_assert!(!segment.text.is_empty());
                }
                for pair in lyrics.lines.windows(2) {
                    prop_assert!(pair[0].start_ms <= pair[1].start_ms);
                    prop_assert!(pair[0].end_ms <= pair[1].start_ms);
                }
            }
        }

        #[test]
        fn generated_lrc_files_keep_their_stamps_and_lengths(
            stamps in prop::collection::vec((0u64..=59, 0u64..=59, 0u64..=99), 1..=12),
            words in prop::collection::vec("[A-Za-z]{1,10}", 1..=12),
            duration_seconds in prop::option::of(0u64..=10_000),
        ) {
            let mut stamps = stamps;
            stamps.sort_unstable();
            stamps.dedup();

            let mut lrc = String::new();
            let mut expected = Vec::new();
            for (index, (minutes, seconds, centis)) in stamps.iter().enumerate() {
                let text = format!("{} {index}", words[index % words.len()]);
                let start_ms = minutes * 60_000 + seconds * 1_000 + centis * 10;
                lrc.push_str(&format!(
                    "[{}] {text}\n",
                    lrc_stamp(*minutes, *seconds, *centis)
                ));
                expected.push((start_ms, text));
            }
            let last_start_ms = expected.last().map(|(start_ms, _)| *start_ms).unwrap();
            let duration = duration_seconds.map(|seconds| seconds as f64);
            let last_end_ms = duration
                .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
                .map(|seconds| (seconds * 1_000.0).round() as u64)
                .unwrap_or(last_start_ms + 5_000)
                .max(last_start_ms);

            let lyrics = parse_lrc(&lrc, duration).expect("generated LRC has lyrics");
            prop_assert_eq!(lyrics.lines.len(), expected.len());
            for (index, line) in lyrics.lines.iter().enumerate() {
                let (start_ms, text) = &expected[index];
                let end_ms = expected
                    .get(index + 1)
                    .map(|(next_ms, _)| *next_ms)
                    .unwrap_or(last_end_ms);
                prop_assert_eq!((line.start_ms, line.end_ms), (*start_ms, end_ms));
                prop_assert_eq!(line.text.segments.len(), 1);
                let segment = &line.text.segments[0];
                prop_assert_eq!((segment.start_ms, segment.end_ms), (*start_ms, end_ms));
                prop_assert_eq!(segment.text.as_str(), text.as_str());
            }
        }

        #[test]
        fn duration_distance_is_measured_in_whole_milliseconds(
            candidate in 0.0f64..=10_000.0,
            expected in 0u64..=10_000_000,
        ) {
            let rounded = (candidate * 1_000.0).round() as u64;
            prop_assert_eq!(
                duration_difference_ms(Some(candidate), Some(expected)),
                rounded.abs_diff(expected)
            );
            prop_assert_eq!(duration_difference_ms(None, Some(expected)), u64::MAX);
            prop_assert_eq!(duration_difference_ms(Some(candidate), None), 0);
        }
    }
}
