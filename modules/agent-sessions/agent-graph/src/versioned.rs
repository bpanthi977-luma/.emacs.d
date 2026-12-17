//! Values that change over the replay, kept with every version.
//!
//! Replay applies events in order, numbering them from 0.  A `Versioned` map
//! keeps, for each key, the value after each event that changed it, so the
//! map as it stood after any prefix of the replay is a binary search per key
//! away: the timeline never replays anything to show the past.  Taking the
//! newest versions off (`rewind`) puts the map back to an earlier prefix,
//! which is how an event that arrives late is fitted into the history.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::ops::Index;

#[derive(Clone, Debug)]
pub struct Versioned<T> {
    map: HashMap<String, Vec<(u32, T)>>,
    /// The event being applied: changes made now belong to its version.
    now: u32,
}

impl<T> Default for Versioned<T> {
    fn default() -> Self {
        Versioned { map: HashMap::new(), now: 0 }
    }
}

impl<T: Clone> Versioned<T> {
    /// Make changes from here on part of event NOW's version.
    pub fn begin(&mut self, now: u32) {
        self.now = now;
    }

    /// The newest value for KEY.
    pub fn get(&self, key: &str) -> Option<&T> {
        self.map.get(key).and_then(|v| v.last()).map(|(_, value)| value)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    /// The value for KEY to change in the current event's version: the
    /// first change in an event copies the newest version, later ones in the
    /// same event change that copy.
    pub fn get_mut(&mut self, key: &str) -> Option<&mut T> {
        let versions = self.map.get_mut(key)?;
        Some(Self::current(versions, self.now))
    }

    /// Like `get_mut`, creating KEY with DEFAULT when it has no value yet.
    pub fn get_or_insert_with(&mut self, key: &str, default: impl FnOnce() -> T) -> &mut T {
        let now = self.now;
        match self.map.entry(key.to_string()) {
            Entry::Occupied(entry) => Self::current(entry.into_mut(), now),
            Entry::Vacant(entry) => &mut entry.insert(vec![(now, default())])[0].1,
        }
    }

    /// Set KEY's value in the current event's version.
    pub fn insert(&mut self, key: &str, value: T) {
        match self.get_mut(key) {
            Some(slot) => *slot = value,
            None => {
                self.map.insert(key.to_string(), vec![(self.now, value)]);
            }
        }
    }

    fn current(versions: &mut Vec<(u32, T)>, now: u32) -> &mut T {
        let (at, value) = versions.last().expect("a key has a version");
        if *at != now {
            let copy = value.clone();
            versions.push((now, copy));
        }
        &mut versions.last_mut().unwrap().1
    }

    /// The newest values.
    pub fn values(&self) -> impl Iterator<Item = &T> {
        self.map.values().filter_map(|v| v.last()).map(|(_, value)| value)
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    /// The map as it stood after the first UPTO events.
    pub fn at(&self, upto: usize) -> At<'_, T> {
        At { map: self, upto }
    }

    /// Forget every version made by event UPTO or later.
    pub fn rewind(&mut self, upto: usize) {
        self.map.retain(|_, versions| {
            let keep = versions.partition_point(|(at, _)| (*at as usize) < upto);
            versions.truncate(keep);
            keep > 0
        });
    }

    /// Give back the room the version lists grew into, after a large batch.
    pub fn shrink_to_fit(&mut self) {
        for versions in self.map.values_mut() {
            versions.shrink_to_fit();
        }
        self.map.shrink_to_fit();
    }

    /// How many versions are kept, for measuring.
    pub fn version_count(&self) -> usize {
        self.map.values().map(Vec::len).sum()
    }
}

/// A `Versioned` map as it stood after a prefix of the replay.
pub struct At<'a, T> {
    map: &'a Versioned<T>,
    upto: usize,
}

impl<T> Clone for At<'_, T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for At<'_, T> {}

impl<'a, T> At<'a, T> {
    fn version(&self, versions: &'a [(u32, T)]) -> Option<&'a T> {
        // Newest first: the live graph and recent moments are the common asks.
        if let Some((at, value)) = versions.last()
            && (*at as usize) < self.upto
        {
            return Some(value);
        }
        let n = versions.partition_point(|(at, _)| (*at as usize) < self.upto);
        n.checked_sub(1).map(|i| &versions[i].1)
    }

    pub fn get(&self, key: &str) -> Option<&'a T> {
        self.map.map.get(key).and_then(|v| self.version(v))
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn values(&self) -> impl Iterator<Item = &'a T> + 'a {
        let at = *self;
        self.map.map.values().filter_map(move |v| at.version(v))
    }

    pub fn keys(&self) -> impl Iterator<Item = &'a String> + 'a {
        let at = *self;
        self.map.map.iter().filter(move |(_, v)| at.version(v).is_some()).map(|(k, _)| k)
    }

    pub fn len(&self) -> usize {
        self.values().count()
    }
}

impl<T: Clone, K: AsRef<str> + ?Sized> Index<&K> for Versioned<T> {
    type Output = T;
    fn index(&self, key: &K) -> &T {
        self.get(key.as_ref()).expect("no such key")
    }
}

impl<T, K: AsRef<str> + ?Sized> Index<&K> for At<'_, T> {
    type Output = T;
    fn index(&self, key: &K) -> &T {
        self.get(key.as_ref()).expect("no such key")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_prefix_sees_the_values_it_had() {
        let mut m: Versioned<u32> = Versioned::default();
        m.begin(0);
        m.insert("a", 1);
        m.begin(2);
        *m.get_mut("a").unwrap() += 1;
        *m.get_mut("a").unwrap() += 1;
        m.insert("b", 7);
        assert_eq!(m.at(0).get("a"), None);
        assert_eq!(m.at(1).get("a"), Some(&1));
        assert_eq!(m.at(2).get("a"), Some(&1));
        assert_eq!(m.at(3).get("a"), Some(&3), "two changes in one event make one version");
        assert_eq!(m.at(2).len(), 1);
        assert_eq!(m.at(usize::MAX).len(), 2);
        assert_eq!(m.version_count(), 3);
        m.rewind(1);
        assert_eq!(m["a"], 1);
        assert!(!m.contains_key("b"));
    }
}
