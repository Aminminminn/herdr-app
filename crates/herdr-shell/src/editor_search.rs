// HERDR: the find bar of a script editor.
//! The find bar of a script editor.
//!
//! The editor already finds and highlights the matches of a query, and Ctrl+F
//! (Cmd+F on macOS) opens its search session. This bar is the field and the
//! count for that session. It shows over the top right corner of the editor
//! while the session is open.

use gpui::{
    AppContext as _, Context, Entity, InteractiveElement as _, IntoElement, MouseButton,
    ParentElement as _, Render, StatefulInteractiveElement as _, Styled as _, Subscription,
    Window, div, prelude::FluentBuilder as _, px,
};
use gpui_base::input::{EditorState, Escape, Input, InputEvent, InputState, Search};

pub(crate) struct EditorSearchBar {
    editor: Entity<EditorState>,
    query: Entity<InputState>,
    /// The editor's `search_activation_revision` this bar last answered.
    revision: u64,
    /// The session was open at the last render.
    shown: bool,
    _subscriptions: [Subscription; 2],
}

impl EditorSearchBar {
    pub(crate) fn new(
        editor: Entity<EditorState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find"));
        let revision = editor.read(cx).search_activation_revision();
        let subscriptions = [
            cx.observe_in(&editor, window, Self::editor_changed),
            cx.subscribe_in(&query, window, Self::query_event),
        ];
        Self {
            editor,
            query,
            revision,
            shown: false,
            _subscriptions: subscriptions,
        }
    }

    /// Each Ctrl+F advances the revision: the field takes the editor's query
    /// (the selected text, or the last query) and the keyboard, all selected.
    fn editor_changed(
        &mut self,
        editor: Entity<EditorState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (revision, open, query) = {
            let state = editor.read(cx);
            let session = state.search_session();
            (
                state.search_activation_revision(),
                session.open,
                session.query.clone(),
            )
        };
        if revision != self.revision && open {
            self.revision = revision;
            self.query.update(cx, |field, cx| {
                if field.value().as_ref() != query {
                    field.set_value(query, window, cx);
                }
                field.focus(window, cx);
                field.select_all(window, cx);
            });
            self.reveal(cx);
        }
        if open || self.shown {
            cx.notify();
        }
    }

    fn query_event(
        &mut self,
        field: &Entity<InputState>,
        event: &InputEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            InputEvent::Change => {
                let query = field.read(cx).value().to_string();
                self.editor
                    .update(cx, |editor, cx| editor.set_search_query(query, true, cx));
                self.reveal(cx);
            }
            InputEvent::PressEnter { shift, .. } => self.step(*shift, cx),
            _ => {}
        }
    }

    /// Scroll to the current match. A new query starts at the first match in
    /// view, and it can be below the view. The editor has no call that only
    /// scrolls, so this steps back and then forward: the current match stays,
    /// and the last step decides the scroll.
    fn reveal(&mut self, cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            if editor.search_session().matcher.current().is_some() {
                editor.previous_search_match(cx);
                editor.next_search_match(cx);
            }
        });
    }

    /// Go to the next match, or to the previous one.
    fn step(&mut self, previous: bool, cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            if previous {
                editor.previous_search_match(cx);
            } else {
                editor.next_search_match(cx);
            }
        });
    }

    /// End the search. The current match becomes the selection, so the caret
    /// stays where the search went, and the editor takes the keyboard back.
    pub(crate) fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            let session = editor.search_session();
            let current = session
                .matcher
                .current()
                .and_then(|ix| session.matcher.matched_ranges().get(ix).cloned());
            editor.close_search(cx);
            if let Some(range) = current {
                editor.set_selected_range(range, cx);
            }
            editor.focus(window, cx);
        });
        cx.notify();
    }

    fn button(
        id: &'static str,
        glyph: &'static str,
        hover: gpui::Hsla,
        on_click: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        div()
            .id(id)
            .flex_none()
            .ml_1()
            .w(px(24.))
            .h(px(24.))
            .flex()
            .items_center()
            .justify_center()
            .rounded_sm()
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |this, _, window, cx| on_click(this, window, cx)))
            .child(glyph)
    }
}

impl Render for EditorSearchBar {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (open, label) = {
            let session = self.editor.read(cx).search_session();
            let label = if session.query.is_empty() {
                String::new()
            } else {
                match session.matcher.current() {
                    Some(ix) => format!("{} / {}", ix + 1, session.matcher.len()),
                    None => "No matches".to_owned(),
                }
            };
            (session.open, label)
        };
        self.shown = open;
        if !open {
            return div().absolute().into_any_element();
        }
        let colors = gpui_base::Theme::global(cx).tokens.colors;
        let refocus = |this: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            this.query.update(cx, |field, cx| field.focus(window, cx));
        };
        div()
            .id("editor-find-bar")
            .absolute()
            .top_2()
            .left_0()
            .right_0()
            .ml_auto()
            .mr_4()
            .max_w(px(360.))
            .min_h(px(34.))
            .flex()
            .items_center()
            .overflow_hidden()
            .px_1()
            .rounded_md()
            .border_1()
            .border_color(colors.border)
            .bg(colors.surface)
            .text_color(colors.foreground)
            .shadow_md()
            // A click on the bar stays on the bar: the editor under it would take the keyboard.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_action(cx.listener(|this, _: &Escape, window, cx| this.close(window, cx)))
            // Ctrl+F again in the field selects the query to type over it.
            .on_action(cx.listener(|this, _: &Search, window, cx| {
                this.query.update(cx, |field, cx| field.select_all(window, cx));
            }))
            .child(
                div()
                    .flex_1()
                    .min_w(px(48.))
                    .self_stretch()
                    .child(Input::new(&self.query)),
            )
            .when(!label.is_empty(), |bar| {
                bar.child(
                    div()
                        .flex_none()
                        .pl_1()
                        .whitespace_nowrap()
                        .text_xs()
                        .text_color(colors.muted_foreground)
                        .child(label),
                )
            })
            .child(Self::button(
                "editor-find-previous",
                "↑",
                colors.accent,
                move |this, window, cx| {
                    this.step(true, cx);
                    refocus(this, window, cx);
                },
                cx,
            ))
            .child(Self::button(
                "editor-find-next",
                "↓",
                colors.accent,
                move |this, window, cx| {
                    this.step(false, cx);
                    refocus(this, window, cx);
                },
                cx,
            ))
            .child(Self::button(
                "editor-find-close",
                "×",
                colors.accent,
                |this, window, cx| this.close(window, cx),
                cx,
            ))
            .into_any_element()
    }
}
