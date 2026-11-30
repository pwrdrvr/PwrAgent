import type {
  AppServerThreadImagePart,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { useThreadLinks } from "../../lib/thread-links";
import { ThreadChip } from "./ThreadChip";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptImageGrid } from "./TranscriptImageTile";
import { openImageGallery } from "./ImageGalleryLayer";

/** Rich input inspection uses the same Markdown, image and navigation primitives as history. */
export function TurnInputContent(props: {
  input: AppServerTurnInputItem[];
  imageParts?: AppServerThreadImagePart[];
  origin?: AppServerThreadMessageOrigin;
  desktopApi?: DesktopApi;
  /** Focus target when the lightbox closes after this view has gone. */
  onFallbackFocus?: () => void;
}) {
  // One gallery over every image the message shows, in the order it shows
  // them, as a sent message's images page in the transcript. The window's
  // gallery holds its own copy, so sending the message (which removes this
  // view) leaves an open lightbox where it is.
  const hasResolvedImageParts = Boolean(props.imageParts && props.imageParts.length > 0);
  const images: AppServerThreadImagePart[] =
    hasResolvedImageParts
      ? props.imageParts!
      : props.input.flatMap((item) =>
          item.type === "image"
            ? [{ type: "image" as const, url: item.url, alt: item.name ?? "Attached image" }]
            : [],
        );
  const nonImageItems = props.input.filter(
    (item): item is Exclude<AppServerTurnInputItem, { type: "image" }> => {
      if (item.type === "image") {
        return false;
      }
      if (hasResolvedImageParts && item.type === "localImage") {
        return false;
      }
      if (item.type === "text" && item.text.trim() === "") {
        return false;
      }
      return true;
    },
  );
  const openImage = (target: AppServerThreadImagePart) => {
    const index = Math.max(0, images.indexOf(target));
    openImageGallery({
      items: images.map((image) => ({ src: image.url, alt: image.alt ?? "Attached image" })),
      index,
      ...(props.onFallbackFocus ? { onFallbackFocus: props.onFallbackFocus } : {}),
    });
  };
  const links = useThreadLinks();
  const source = props.origin?.sourceThread;
  const link = source
    ? links?.resolve(source) ?? { ...source, title: source.title ?? "Source thread" }
    : undefined;
  return (
    <div className="turn-input-content">
      {link && links ? (
        <ThreadChip link={link} onOpen={links.show} fallbackLabel={source?.title} />
      ) : null}
      {images.length > 0 ? (
        <div className="turn-input-content__media">
          <TranscriptImageGrid
            align="start"
            desktopApi={props.desktopApi}
            images={images}
            onOpenImage={openImage}
          />
        </div>
      ) : null}
      {nonImageItems.length > 0 ? (
        <div className="turn-input-content__body">
          {nonImageItems.map((item, index) => {
            if (item.type === "text") {
              return <ThreadMarkdown key={index} text={item.text} desktopApi={props.desktopApi} />;
            }
            return (
              <div key={index}>
                {item.name ?? (item.type === "file" ? "Attached file" : item.path)}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
