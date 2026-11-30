use std::{
    fs::File,
    io::{ErrorKind, Write},
    os::fd::{AsRawFd, BorrowedFd, OwnedFd},
};

use calloop::{LoopHandle, PostAction};
use filedescriptor::{FileDescriptor, Pipe};
use strum::IntoEnumIterator;
use wayland_client::{
    Connection, Proxy, backend::ObjectId, protocol::wl_data_offer::WlDataOffer,
};
use wayland_protocols::wp::primary_selection::zv1::client::zwp_primary_selection_offer_v1::ZwpPrimarySelectionOfferV1;

use crate::linux::ClipboardRead;
use crate::linux::platform::{PIPE_READ_TIMEOUT, read_fd_with_timeout};
use gpui::{ClipboardEntry, ClipboardItem, Image, ImageFormat, hash};

/// Text mime types that we'll offer to other programs.
pub(crate) const TEXT_MIME_TYPES: [&str; 3] =
    ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain"];
pub(crate) const FILE_LIST_MIME_TYPE: &str = "text/uri-list";

/// Text mime types that we'll accept from other programs.
pub(crate) const ALLOWED_TEXT_MIME_TYPES: [&str; 2] = ["text/plain;charset=utf-8", "UTF8_STRING"];

pub(crate) struct Clipboard {
    connection: Connection,
    loop_handle: LoopHandle<'static, ()>,
    self_mime: String,

    // Internal clipboard
    contents: Option<ClipboardItem>,
    primary_contents: Option<ClipboardItem>,

    // External clipboard
    cached_read: Option<ClipboardItem>,
    current_offer: Option<DataOffer<WlDataOffer>>,
    cached_primary_read: Option<ClipboardItem>,
    current_primary_offer: Option<DataOffer<ZwpPrimarySelectionOfferV1>>,
}

pub(crate) trait ReceiveData {
    fn receive_data(&self, mime_type: String, fd: BorrowedFd<'_>);
}

impl ReceiveData for WlDataOffer {
    fn receive_data(&self, mime_type: String, fd: BorrowedFd<'_>) {
        self.receive(mime_type, fd);
    }
}

impl ReceiveData for ZwpPrimarySelectionOfferV1 {
    fn receive_data(&self, mime_type: String, fd: BorrowedFd<'_>) {
        self.receive(mime_type, fd);
    }
}

#[derive(Clone, Debug)]
/// Wrapper for `WlDataOffer` and `ZwpPrimarySelectionOfferV1`, used to help track mime types.
pub(crate) struct DataOffer<T: ReceiveData> {
    pub inner: T,
    mime_types: Vec<String>,
}

impl<T: ReceiveData> DataOffer<T> {
    pub fn new(offer: T) -> Self {
        Self {
            inner: offer,
            mime_types: Vec::new(),
        }
    }

    pub fn add_mime_type(&mut self, mime_type: String) {
        self.mime_types.push(mime_type)
    }

    fn has_mime_type(&self, mime_type: &str) -> bool {
        self.mime_types.iter().any(|t| t == mime_type)
    }

    fn read_bytes(&self, connection: &Connection, mime_type: &str) -> Option<Vec<u8>> {
        read_pipe(self.receive(connection, mime_type), mime_type)
    }

    /// Asks the clipboard's owner for `mime_type`: the pipe it writes the data to.
    fn receive(&self, connection: &Connection, mime_type: &str) -> FileDescriptor {
        let pipe = Pipe::new().unwrap();
        self.inner.receive_data(mime_type.to_string(), unsafe {
            BorrowedFd::borrow_raw(pipe.write.as_raw_fd())
        });
        let fd = pipe.read;
        drop(pipe.write);

        connection.flush().unwrap();
        fd
    }

    fn text_mime_type(&self) -> Option<&String> {
        self.mime_types.iter().find(|&mime_type| {
            ALLOWED_TEXT_MIME_TYPES
                .iter()
                .any(|&allowed| allowed == mime_type)
        })
    }

    fn read_text(&self, connection: &Connection) -> Option<ClipboardItem> {
        let mime_type = self.text_mime_type()?;
        text_item(self.read_bytes(connection, mime_type)?)
    }

    fn read_image(&self, connection: &Connection) -> Option<ClipboardItem> {
        for format in ImageFormat::iter() {
            let mime_type = format.mime_type();
            if !self.has_mime_type(mime_type) {
                continue;
            }

            if let Some(bytes) = self.read_bytes(connection, mime_type) {
                return Some(image_item(format, bytes));
            }
        }
        None
    }
}

/// Reads the data the clipboard's owner writes to `fd`, until it closes the pipe.
/// It blocks, for at most `PIPE_READ_TIMEOUT` between two parts of the data.
fn read_pipe(fd: FileDescriptor, mime_type: &str) -> Option<Vec<u8>> {
    let started = std::time::Instant::now();
    let result = read_fd_with_timeout(fd, PIPE_READ_TIMEOUT);
    log::debug!(
        "clipboard read {mime_type}: {} ms, {} bytes",
        started.elapsed().as_millis(),
        result.as_ref().map_or(0, Vec::len),
    );

    match result {
        Ok(bytes) => Some(bytes),
        Err(err) => {
            log::error!("error reading clipboard pipe: {err:?}");
            None
        }
    }
}

fn text_item(bytes: Vec<u8>) -> Option<ClipboardItem> {
    let text_content = match String::from_utf8(bytes) {
        Ok(content) => content,
        Err(e) => {
            log::error!("Failed to convert clipboard content to UTF-8: {}", e);
            return None;
        }
    };

    // Normalize the text to unix line endings, otherwise
    // copying from eg: firefox inserts a lot of blank
    // lines, and that is super annoying.
    let result = text_content.replace("\r\n", "\n");
    Some(ClipboardItem::new_string(result))
}

fn image_item(format: ImageFormat, bytes: Vec<u8>) -> ClipboardItem {
    let id = hash(&bytes);
    ClipboardItem {
        entries: vec![ClipboardEntry::Image(Image { format, bytes, id })],
    }
}

impl Clipboard {
    pub fn new(connection: Connection, loop_handle: LoopHandle<'static, ()>) -> Self {
        Self {
            connection,
            loop_handle,
            self_mime: format!("pid/{}", std::process::id()),

            contents: None,
            primary_contents: None,

            cached_read: None,
            current_offer: None,
            cached_primary_read: None,
            current_primary_offer: None,
        }
    }

    pub fn set(&mut self, item: ClipboardItem) {
        self.contents = Some(item);
    }

    pub fn set_primary(&mut self, item: ClipboardItem) {
        self.primary_contents = Some(item);
    }

    pub fn set_offer(&mut self, data_offer: Option<DataOffer<WlDataOffer>>) {
        self.cached_read = None;
        self.current_offer = data_offer;
    }

    pub fn set_primary_offer(&mut self, data_offer: Option<DataOffer<ZwpPrimarySelectionOfferV1>>) {
        self.cached_primary_read = None;
        self.current_primary_offer = data_offer;
    }

    pub fn self_mime(&self) -> String {
        self.self_mime.clone()
    }

    pub fn send(&self, _mime_type: String, fd: OwnedFd) {
        if let Some(text) = self.contents.as_ref().and_then(|contents| contents.text()) {
            self.send_bytes(fd, text.as_bytes().to_owned());
        }
    }

    pub fn send_primary(&self, _mime_type: String, fd: OwnedFd) {
        if let Some(text) = self
            .primary_contents
            .as_ref()
            .and_then(|contents| contents.text())
        {
            self.send_bytes(fd, text.as_bytes().to_owned());
        }
    }

    pub fn read(&mut self) -> Option<ClipboardItem> {
        let offer = self.current_offer.as_ref()?;
        if let Some(cached) = self.cached_read.clone() {
            return Some(cached);
        }

        if offer.has_mime_type(&self.self_mime) {
            return self.contents.clone();
        }

        let item = offer
            .read_text(&self.connection)
            .or_else(|| offer.read_image(&self.connection))?;

        self.cached_read = Some(item.clone());
        Some(item)
    }

    /// `read`, but the wait for the clipboard's owner to write is left to the caller,
    /// for a background thread: the owner can take seconds (WSLg's bridge to the
    /// Windows clipboard). Text comes first, else an image. The caller gives the
    /// result back to `keep_read`, which caches it as `read` does.
    pub fn start_read(&mut self) -> ClipboardRead {
        let Some(offer) = self.current_offer.as_ref() else {
            return ClipboardRead::Done(None);
        };
        if let Some(cached) = self.cached_read.clone() {
            return ClipboardRead::Done(Some(cached));
        }
        if offer.has_mime_type(&self.self_mime) {
            return ClipboardRead::Done(self.contents.clone());
        }
        let read: Box<dyn FnOnce() -> Option<ClipboardItem> + Send> =
            if let Some(mime_type) = offer.text_mime_type().cloned() {
                let fd = offer.receive(&self.connection, &mime_type);
                Box::new(move || read_pipe(fd, &mime_type).and_then(text_item))
            } else if let Some(format) =
                ImageFormat::iter().find(|format| offer.has_mime_type(format.mime_type()))
            {
                let fd = offer.receive(&self.connection, format.mime_type());
                Box::new(move || {
                    read_pipe(fd, format.mime_type()).map(|bytes| image_item(format, bytes))
                })
            } else {
                return ClipboardRead::Done(None);
            };
        ClipboardRead::Blocking { read, keep: None }
    }

    /// The clipboard contents that a read starts from.
    pub fn offer_id(&self) -> Option<ObjectId> {
        self.current_offer.as_ref().map(|offer| offer.inner.id())
    }

    /// Caches a finished `start_read` of `offer`, if the clipboard still holds it.
    pub fn keep_read(&mut self, offer: &ObjectId, item: &Option<ClipboardItem>) {
        if self.offer_id().as_ref() == Some(offer) && self.cached_read.is_none() {
            self.cached_read = item.clone();
        }
    }

    pub fn read_primary(&mut self) -> Option<ClipboardItem> {
        let offer = self.current_primary_offer.as_ref()?;
        if let Some(cached) = self.cached_primary_read.clone() {
            return Some(cached);
        }

        if offer.has_mime_type(&self.self_mime) {
            return self.primary_contents.clone();
        }

        let item = offer
            .read_text(&self.connection)
            .or_else(|| offer.read_image(&self.connection))?;

        self.cached_primary_read = Some(item.clone());
        Some(item)
    }

    pub fn send_bytes(&self, fd: OwnedFd, bytes: Vec<u8>) {
        let mut written = 0;
        self.loop_handle
            .insert_source(
                calloop::generic::Generic::new(
                    File::from(fd),
                    calloop::Interest::WRITE,
                    calloop::Mode::Level,
                ),
                move |_, file, _| {
                    let file = unsafe { file.get_mut() };
                    loop {
                        match file.write(&bytes[written..]) {
                            Ok(n) if written + n == bytes.len() => {
                                written += n;
                                break Ok(PostAction::Remove);
                            }
                            Ok(n) => written += n,
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                                break Ok(PostAction::Continue);
                            }
                            Err(_) => break Ok(PostAction::Remove),
                        }
                    }
                },
            )
            .unwrap();
    }
}
