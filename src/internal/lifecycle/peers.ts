import type { WebContentsLike } from '../types.js';

type OnLost = (reason: string) => void;
interface Group {
  callbacks: Set<OnLost>;
  detach: () => void;
}

/** Share one set of document listeners across incoming and outgoing calls. */
export class Peers {
  private readonly groups = new Map<number, Group>();
  track(peer: WebContentsLike, callback: OnLost) {
    let group = this.groups.get(peer.id);
    if (!group) {
      const callbacks = new Set<OnLost>();
      const detach = () => {
        this.groups.delete(peer.id);
        peer.off('did-start-navigation', navigate);
        peer.off('render-process-gone', gone);
        peer.off('destroyed', destroyed);
      };
      const destroyed = () => lost('was destroyed');
      const gone = () => lost('exited unexpectedly');
      const lost = (reason: string) => {
        detach();
        for (const fn of Array.from(callbacks)) fn(reason);
      };
      const navigate = (
        event: unknown,
        _url: unknown,
        inPlace: unknown,
        main: unknown,
      ) => {
        const details = event as {
          isMainFrame?: boolean;
          isSameDocument?: boolean;
        };
        if (
          (details?.isMainFrame ?? main !== false) &&
          !(details?.isSameDocument ?? inPlace === true)
        )
          lost('navigated');
      };
      group = { callbacks, detach };
      this.groups.set(peer.id, group);
      peer.on('did-start-navigation', navigate);
      peer.once('render-process-gone', gone);
      peer.once('destroyed', destroyed);
    }
    group.callbacks.add(callback);
    return () => {
      if (
        group.callbacks.delete(callback) &&
        !group.callbacks.size &&
        this.groups.get(peer.id) === group
      )
        group.detach();
    };
  }
}
