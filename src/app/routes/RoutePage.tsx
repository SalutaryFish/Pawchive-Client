import { lazy, Suspense } from "react";
import { HomePage, PlaylistPage } from "../../features/playlists";
import type { Route } from "../../shared/types";

const CreatorsPage = lazy(() =>
  import("../../features/creators").then(({ CreatorsPage }) => ({ default: CreatorsPage })),
);
const CreatorProfilePage = lazy(() =>
  import("../../features/creators").then(({ CreatorProfilePage }) => ({ default: CreatorProfilePage })),
);
const DiscoverPage = lazy(() =>
  import("../../features/posts").then(({ DiscoverPage }) => ({ default: DiscoverPage })),
);
const PostDetailPage = lazy(() =>
  import("../../features/posts").then(({ PostDetailPage }) => ({ default: PostDetailPage })),
);
const DownloadsPage = lazy(() =>
  import("../../features/downloads").then(({ DownloadsPage }) => ({ default: DownloadsPage })),
);
const SearchPage = lazy(() =>
  import("../../features/search").then(({ SearchPage }) => ({ default: SearchPage })),
);
const SettingsPage = lazy(() =>
  import("../../features/settings").then(({ SettingsPage }) => ({ default: SettingsPage })),
);

export function RoutePage({ route }: { route: Route }) {
  return (
    <Suspense fallback={<p role="status" className="py-6 text-center text-muted">Loading…</p>}>
      <PageContent route={route} />
    </Suspense>
  );
}

function PageContent({ route }: { route: Route }) {
  switch (route.name) {
    case "home":
      return <HomePage />;
    case "discover":
      return <DiscoverPage />;
    case "creators":
      return <CreatorsPage query={route.query ?? ""} />;
    case "creator":
      if (route.service && route.creatorId) {
        return (
          <CreatorProfilePage
            key={`${route.service}:${route.creatorId}`}
            service={route.service}
            creatorId={route.creatorId}
          />
        );
      }
      return <CreatorsPage />;
    case "post":
      if (route.service && route.creatorId && route.postId) {
        return (
          <PostDetailPage
            key={`${route.service}:${route.creatorId}:${route.postId}`}
            service={route.service}
            creatorId={route.creatorId}
            postId={route.postId}
          />
        );
      }
      return <DiscoverPage />;
    case "search":
      return <SearchPage query={route.query ?? ""} />;
    case "playlist":
      return route.playlistId !== undefined && route.playlistId !== null ? (
        <PlaylistPage playlistId={route.playlistId} />
      ) : (
        <HomePage />
      );
    case "downloads":
      return route.service && route.creatorId ? (
        <DownloadsPage
          key={`${route.service}:${route.creatorId}`}
          creator={{ service: route.service, creatorId: route.creatorId }}
        />
      ) : (
        <DownloadsPage />
      );
    case "settings":
      return <SettingsPage />;
    default:
      return <HomePage />;
  }
}
